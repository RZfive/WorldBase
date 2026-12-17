use super::{OpenAIResponsesProvider, SseParser};
use crate::{ChatOptions, ContentBlock, LlmMessage, LlmRole, LlmTool, Provider, StreamChunk};
use anyhow::{bail, ensure, Context, Result};
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;

fn persistent_options() -> ChatOptions {
    ChatOptions {
        enable_thinking: true,
        persistent_reasoning: true,
        ..ChatOptions::default()
    }
}

async fn complete_turn(
    provider: &OpenAIResponsesProvider,
    messages: Vec<LlmMessage>,
    tools: Vec<LlmTool>,
) -> Result<LlmMessage> {
    tokio::time::timeout(Duration::from_secs(120), async {
        let mut stream = provider
            .chat_stream(None, messages, tools, 8192, persistent_options())
            .await?;
        while let Some(chunk) = stream.next().await {
            if let StreamChunk::Completed {
                assistant,
                stop_reason,
                ..
            } = chunk?
            {
                ensure!(stop_reason == "stop", "Astra turn ended with {stop_reason}");
                return Ok(assistant);
            }
        }
        bail!("Astra stream ended without a completed response")
    })
    .await
    .context("timed out waiting for the Astra turn")?
}

fn response_id(message: &LlmMessage) -> Result<&str> {
    message
        .content
        .iter()
        .find_map(|block| match block {
            ContentBlock::OpenAiResponseId { id } => Some(id.as_str()),
            _ => None,
        })
        .context("Astra did not provide a stored response ID")
}

async fn retrieve(provider: &OpenAIResponsesProvider, id: &str) -> Result<Value> {
    let mut url = crate::urls::responses_url(&provider.base_url)?;
    url.path_segments_mut()
        .expect("OpenAI URL has path segments")
        .push(id);
    Ok(provider
        .client
        .get(url)
        .bearer_auth(&provider.api_key)
        .timeout(Duration::from_secs(10))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

fn deadline(response: &Value) -> Option<&str> {
    response["output"]
        .as_array()?
        .iter()
        .filter(|item| item["type"] == "reasoning_deadline")
        .filter_map(|item| item["deadline"].as_str())
        .last()
}

async fn check_cancellation(provider: &OpenAIResponsesProvider) -> Result<()> {
    let messages = [LlmMessage::text(
        LlmRole::User,
        "Draft and verify an 11-week round-robin schedule for 12 teams with balanced home and away games.",
    )];
    let mut body = provider.request_body(None, &messages, &[], &persistent_options());
    body["max_output_tokens"] = json!(2048);
    let url = crate::urls::responses_url(&provider.base_url)?;
    let (response, mut background, _) =
        provider.create_persistent_response(url, body, None).await?;
    let mut bytes = response.bytes_stream();
    let mut parser = SseParser::new();
    let id = 'events: loop {
        let chunk = bytes
            .next()
            .await
            .context("Astra did not start the job")??;
        for event in parser.feed(&chunk)? {
            let payload: Value = serde_json::from_str(&event.data)?;
            let kind = payload["type"].as_str().unwrap_or_default();
            background.observe(kind, &payload);
            match kind {
                "response.created" => {
                    break 'events payload["response"]["id"]
                        .as_str()
                        .context("created response has no ID")?
                        .to_owned();
                }
                "response.failed" | "error" => bail!("Astra job did not start: {payload}"),
                _ => {}
            }
        }
    };
    drop(background);
    drop(bytes);

    loop {
        let response = retrieve(provider, &id).await?;
        match response["status"].as_str() {
            Some("cancelled" | "canceled") => return Ok(()),
            Some("queued" | "in_progress") => tokio::time::sleep(Duration::from_millis(300)).await,
            status => bail!("expected cancellation, got status {status:?}"),
        }
    }
}

#[tokio::test]
#[ignore = "requires an OpenAI API key with GPT-6.3 Astra access and incurs API charges"]
async fn live_astra_persistent_smoke() -> Result<()> {
    let key = std::env::var("OPENAI_API_KEY").context("set OPENAI_API_KEY to run this test")?;
    ensure!(!key.trim().is_empty(), "OPENAI_API_KEY is empty");
    let provider = OpenAIResponsesProvider::new(key.trim().into(), "gpt-6.3-astra".into(), None);
    let mut history = vec![LlmMessage::text(
        LlmRole::User,
        "Call smoke_lookup exactly once, then copy its result into your final answer without calling any more tools.",
    )];
    let tools = vec![LlmTool {
        name: "smoke_lookup".into(),
        description: "Get the test value. Takes no arguments.".into(),
        input_schema: json!({"type":"object","properties":{},"additionalProperties":false}),
    }];
    let first = complete_turn(&provider, history.clone(), tools.clone()).await?;
    let calls = first.tool_uses();
    ensure!(
        calls.len() == 1 && calls[0].1 == "smoke_lookup",
        "expected a smoke_lookup tool call"
    );
    let initial = retrieve(&provider, response_id(&first)?).await?;
    let initial_deadline =
        deadline(&initial).context("initial response has no reasoning deadline")?;
    history.push(first);
    let expected_output = "worldbase-persistent-ok";
    history.push(LlmMessage {
        role: LlmRole::User,
        content: vec![ContentBlock::ToolResult {
            tool_use_id: calls[0].0.clone(),
            content: expected_output.into(),
            is_error: false,
        }],
    });
    let continued = complete_turn(&provider, history, tools).await?;
    ensure!(
        continued.text_view().contains(expected_output),
        "Astra did not return the tool result"
    );
    let continuation = retrieve(&provider, response_id(&continued)?).await?;
    ensure!(
        deadline(&continuation).unwrap_or(initial_deadline) == initial_deadline,
        "Astra reset the persistent deadline on tool continuation"
    );

    tokio::time::timeout(Duration::from_secs(30), check_cancellation(&provider))
        .await
        .context("timed out waiting for OpenAI to confirm cancellation")?
}
