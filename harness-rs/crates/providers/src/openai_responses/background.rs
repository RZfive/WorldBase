use anyhow::{bail, Context, Result};
use reqwest::{header::HeaderMap, Client, Response, Url};
use serde_json::Value;
use std::time::Duration;

const MAX_CONSECUTIVE_RESUMES: usize = 3;

pub(super) struct BackgroundResponse {
    client: Client,
    api_key: String,
    headers: HeaderMap,
    create_url: Url,
    response_id: Option<String>,
    cursor: Option<u64>,
    resume_attempts: usize,
}

impl BackgroundResponse {
    pub(super) fn new(
        client: Client,
        api_key: String,
        headers: HeaderMap,
        create_url: Url,
    ) -> Self {
        Self {
            client,
            api_key,
            headers,
            create_url,
            response_id: None,
            cursor: None,
            resume_attempts: 0,
        }
    }

    pub(super) fn observe(&mut self, event: &str, payload: &Value) -> bool {
        if !event.starts_with("response.") {
            return true;
        }
        if self.response_id.is_none() {
            self.response_id = payload["response"]["id"]
                .as_str()
                .filter(|id| {
                    !id.is_empty()
                        && id
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                })
                .map(str::to_owned);
        }
        if let Some(sequence) = payload["sequence_number"].as_u64() {
            if self.cursor.is_some_and(|cursor| sequence <= cursor) {
                return false;
            }
            self.cursor = Some(sequence);
            self.resume_attempts = 0;
        }
        true
    }

    fn response_url(&self, cancel: bool) -> Option<Url> {
        let mut url = self.create_url.clone();
        let mut path = url.path_segments_mut().ok()?;
        path.pop_if_empty().push(self.response_id.as_deref()?);
        if cancel {
            path.push("cancel");
        }
        drop(path);
        Some(url)
    }

    pub(super) async fn resume(&mut self) -> Result<Response> {
        let mut url = self
            .response_url(false)
            .context("OpenAI persistent stream ended before providing a response ID")?;
        let cursor = self
            .cursor
            .context("OpenAI persistent stream ended without a resume cursor")?;
        if self.resume_attempts >= MAX_CONSECUTIVE_RESUMES {
            bail!("OpenAI persistent stream could not be resumed");
        }
        self.resume_attempts += 1;
        url.query_pairs_mut()
            .append_pair("stream", "true")
            .append_pair("starting_after", &cursor.to_string());
        if self.resume_attempts > 1 {
            tokio::time::sleep(Duration::from_secs(self.resume_attempts as u64 - 1)).await;
        }
        let response = crate::http::send_with_retry("OpenAI persistent stream resume", || {
            self.client
                .get(url.clone())
                .bearer_auth(&self.api_key)
                .headers(self.headers.clone())
        })
        .await?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            bail!("OpenAI persistent stream resume failed ({status}): {text}");
        }
        Ok(response)
    }

    pub(super) fn complete(&mut self) -> Option<String> {
        self.response_id.take()
    }
}

impl Drop for BackgroundResponse {
    fn drop(&mut self) {
        let Some(url) = self.response_url(true) else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let request = self
            .client
            .post(url)
            .bearer_auth(&self.api_key)
            .headers(self.headers.clone())
            .timeout(Duration::from_secs(10));
        runtime.spawn(async move {
            let _ = request.send().await;
        });
    }
}
