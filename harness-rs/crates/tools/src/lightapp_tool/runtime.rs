//! Each operation starts a fresh runtime. No module loader, Node,
//! host callbacks, credentials or DOM. The only boundary is JSON in and out.
use anyhow::{ensure, Context as _, Result};
use rquickjs::{CatchResultExt, Context, Ctx, Function, Runtime};
use serde_json::Value;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use worldbase_protocol::types::LightAppAction;

use crate::application::MAX_CAPABILITY_OUTPUT_BYTES;

const MAX_EXECUTION: Duration = Duration::from_secs(1);
static WORKERS: Semaphore = Semaphore::const_new(4);

async fn worker<T: Send + 'static>(
    callback: impl FnOnce(Instant, CancellationToken) -> Result<T> + Send + 'static,
) -> Result<T> {
    let permit = WORKERS.acquire().await?;
    let cancel = CancellationToken::new();
    // Dropping the outer future (including an Agent abort) interrupts the VM.
    let _guard = cancel.clone().drop_guard();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let deadline = Instant::now() + MAX_EXECUTION;
        let result = callback(deadline, cancel);
        ensure!(Instant::now() < deadline, "light app action timed out");
        result
    })
    .await?
}

fn sandbox<T>(
    deadline: Instant,
    cancel: CancellationToken,
    callback: impl FnOnce(Ctx<'_>) -> Result<T>,
) -> Result<T> {
    let runtime = Runtime::new()?;
    runtime.set_memory_limit(32 * 1024 * 1024);
    runtime.set_max_stack_size(512 * 1024);
    runtime.set_interrupt_handler(Some(Box::new(move || {
        cancel.is_cancelled() || Instant::now() >= deadline
    })));
    let context = Context::full(&runtime)?;
    context.with(callback)
}

fn compile<'js>(ctx: &Ctx<'js>, body: &str) -> Result<Function<'js>> {
    // Pass the text as a constructor argument, never interpolate source into
    // the wrapper. Checking syntax on save must not execute any app code.
    let constructor: Function =
        ctx.eval(r#"(code) => new Function('input','state','"use strict";\n' + code)"#)?;
    match constructor.call((body,)).catch(ctx) {
        Ok(function) => Ok(function),
        Err(error) => {
            let message = error.to_string();
            let js = erase_types(body).with_context(|| message.clone())?;
            ensure!(js != body, "{message}");
            constructor
                .call((js,))
                .catch(ctx)
                .map_err(|e| anyhow::anyhow!("{e}"))
        }
    }
}

// Fast path is plain JS. For typed bodies, erase only syntax with no runtime
// semantics, preserving strings, comments and line numbers. Never run tsc,
// module resolvers, project configuration or installation hooks.
fn erase_types(body: &str) -> Result<String> {
    let parsed =
        worldbase_coding::smart_editor::parse_file(std::path::Path::new("action.ts"), body)?;
    ensure!(!parsed.has_syntax_errors(), "invalid TypeScript action");
    let mut js = body.as_bytes().to_vec();
    let mut stack = vec![parsed.tree.root_node()];
    while let Some(node) = stack.pop() {
        let range = match node.kind() {
            "type_annotation"
            | "type_alias_declaration"
            | "interface_declaration"
            | "type_parameters"
            | "type_arguments"
            | "type_predicate_annotation" => Some(node.byte_range()),
            "as_expression" | "satisfies_expression" | "non_null_expression" => {
                let expression = node.named_child(0).context("missing typed expression")?;
                stack.push(expression);
                Some(expression.end_byte()..node.end_byte())
            }
            "?" if node
                .parent()
                .is_some_and(|p| p.kind() == "optional_parameter") =>
            {
                Some(node.byte_range())
            }
            _ => None,
        };
        if let Some(range) = range {
            for byte in &mut js[range] {
                if !matches!(*byte, b'\n' | b'\r') {
                    *byte = b' ';
                }
            }
        } else {
            let mut cursor = node.walk();
            stack.extend(node.children(&mut cursor));
        }
    }
    Ok(String::from_utf8(js)?)
}

pub(super) async fn validate(actions: Vec<LightAppAction>) -> Result<()> {
    if actions.is_empty() {
        return Ok(());
    }
    worker(move |deadline, cancel| {
        for action in &actions {
            if let Some(spec) = &action.wasm {
                ensure!(
                    Instant::now() < deadline && !cancel.is_cancelled(),
                    "validation timed out"
                );
                super::wasm::prepare(spec)
                    .with_context(|| format!("invalid Wasm in action {}", action.name))?;
            }
        }
        if actions.iter().all(|a| a.wasm.is_some()) {
            return Ok(());
        }
        sandbox(deadline, cancel, |ctx| {
            for action in actions.into_iter().filter(|a| a.wasm.is_none()) {
                compile(&ctx, &action.code)
                    .with_context(|| format!("invalid JS/TS in action {}", action.name))?;
            }
            Ok(())
        })
    })
    .await
}

pub(super) async fn run(
    action: LightAppAction,
    input: Value,
    state: Value,
) -> Result<(Value, Option<Value>)> {
    worker(move |deadline, cancel| {
        if let Some(spec) = &action.wasm {
            return Ok((super::wasm::run(spec, &input)?, None));
        }
        sandbox(deadline, cancel, |ctx| {
            let function = compile(&ctx, &action.code)?;
            let input = ctx.json_parse(serde_json::to_vec(&input)?)?;
            let state = ctx.json_parse(serde_json::to_vec(&state)?)?;
            let result: rquickjs::Value = function
                .call((input, state.clone()))
                .catch(&ctx)
                .map_err(|e| anyhow::anyhow!("action failed: {e}"))?;
            ensure!(!result.is_promise(), "actions must return synchronous JSON");
            let json = |value| -> Result<Value> {
                let text = ctx
                    .json_stringify(value)
                    .catch(&ctx)
                    .map_err(|e| anyhow::anyhow!("invalid JSON: {e}"))?
                    .context("action must return JSON")?
                    .to_string()?;
                ensure!(
                    text.len() <= MAX_CAPABILITY_OUTPUT_BYTES,
                    "action output exceeds 2 MiB"
                );
                Ok(serde_json::from_str(&text)?)
            };
            Ok((
                json(result)?,
                if action.mutates {
                    Some(json(state)?)
                } else {
                    None
                },
            ))
        })
    })
    .await
}
