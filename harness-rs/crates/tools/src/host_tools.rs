//! 宿主域工具（domain="host"，需宿主声明 webview_automation/交互能力）：
//! - ask_user：向宿主弹问题（HITL）
//! - read_current_page：读取宿主 WebView 当前页面快照
//! - interact_current_page：对宿主 WebView 执行交互动作
//! （对齐桌面 tool-active-page 的移动端形态）

use super::host_bridge::HostBridge;
use super::{Tool, ToolServices};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

const ASK_TIMEOUT: Duration = Duration::from_secs(300);
// The Electron renderer budgets the whole page request at 50s and the main
// process round-trip at 60s; keep this above both so the host tool does not
// abandon a legitimate startup/readiness/screenshot/wait first.
const PAGE_TIMEOUT: Duration = Duration::from_secs(70);

fn tools_host_bridge(services: &ToolServices) -> Arc<HostBridge> {
    services.host.clone()
}

pub struct AskUserTool;

#[async_trait]
impl Tool for AskUserTool {
    fn name(&self) -> &str {
        "ask_user"
    }
    fn description(&self) -> &str {
        "一次提交 1-4 个澄清问题并等待用户统一回答（人机协作）。请求方案/PRD 审批前，如 open_workspace_tab 可用，先用它把完整方案作为内存 Markdown 文档打开在工作区 tab，再用本工具提一个审批问题；否则先在对话正文完整展示方案。方案未展示时不要请求审批。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "description": "一次列出所有待确认问题；不要拆成连续的单题调用",
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": { "type": "string" },
                            "options": {
                                "type": "array",
                                "description": "1-4 个互斥候选；宿主会自动提供其他/自定义输入",
                                "items": { "type": "string" },
                                "minItems": 1,
                                "maxItems": 4
                            }
                        },
                        "required": ["question", "options"]
                    },
                    "minItems": 1,
                    "maxItems": 4
                }
            },
            "required": ["questions"]
        })
    }
    fn domain(&self) -> &str {
        "host"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let questions = normalize_questions(&input)?;
        let stream = services.current_stream.lock().unwrap().clone();
        let response = tools_host_bridge(services)
            .request(
                &stream,
                "ask_user",
                ask_user_payload(&questions),
                ASK_TIMEOUT,
            )
            .await?;
        let answers = normalize_answers(&response, &questions);
        Ok(json!({ "success": true, "answers": answers }))
    }
}

fn normalized_strings(value: Option<&Value>, key: &str, limit: usize) -> Result<Vec<String>> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let values = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("{key} must be an array of strings"))?;
    anyhow::ensure!(
        values.len() <= limit,
        "{key} must contain at most {limit} items"
    );
    values
        .iter()
        .enumerate()
        .map(|(index, value)| {
            let text = value
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("{key}[{index}] must be a string"))?
                .trim();
            anyhow::ensure!(!text.is_empty(), "{key}[{index}] must not be empty");
            Ok(text.to_owned())
        })
        .collect()
}

fn normalize_questions(input: &Value) -> Result<Vec<(String, Vec<String>)>> {
    let mut questions = Vec::new();
    if let Some(raw_questions) = input.get("questions") {
        let values = raw_questions
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("questions must be an array"))?;
        anyhow::ensure!(!values.is_empty(), "questions must be a non-empty array");
        anyhow::ensure!(values.len() <= 4, "questions must contain at most 4 items");
        for (index, value) in values.iter().enumerate() {
            let value = value
                .as_object()
                .ok_or_else(|| anyhow::anyhow!("question[{index}] must be an object"))?;
            let question = value
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    anyhow::anyhow!("question[{index}] must include a non-empty question")
                })?;
            let options = normalized_strings(
                value.get("options"),
                &format!("question[{index}].options"),
                4,
            )?;
            anyhow::ensure!(
                !options.is_empty(),
                "question[{index}] must include at least one option"
            );
            questions.push((question.to_string(), options));
        }
    } else if let Some(raw_question) = input.get("question") {
        let question = raw_question
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("question must be a string"))?
            .trim();
        anyhow::ensure!(!question.is_empty(), "question must not be empty");
        // Compatibility for native calls persisted before the Electron schema
        // became canonical across clients.
        questions.push((
            question.to_string(),
            normalized_strings(input.get("choices"), "choices", 4)?,
        ));
    }
    anyhow::ensure!(!questions.is_empty(), "questions must be a non-empty array");
    Ok(questions)
}

fn ask_user_payload(questions: &[(String, Vec<String>)]) -> Value {
    let bundled: Vec<_> = questions
        .iter()
        .enumerate()
        .map(|(index, (question, options))| {
            json!({
                "id": format!("q_{}", index + 1),
                "question": question,
                "options": options
            })
        })
        .collect();
    let (question, choices) = &questions[0];
    // The first-question aliases let an older host still answer a one-question
    // request while current hosts consume the complete `questions` batch.
    json!({
        "questions": bundled,
        "question": question,
        "choices": choices
    })
}

fn answer_text(value: &Value) -> String {
    for key in [
        "customAnswer",
        "custom_answer",
        "selectedOption",
        "selected_option",
        "answer",
    ] {
        if let Some(answer) = value
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|answer| !answer.is_empty())
        {
            return answer.to_string();
        }
    }
    value
        .as_str()
        .map(str::trim)
        .unwrap_or_default()
        .to_string()
}

fn normalize_answers(response: &Value, questions: &[(String, Vec<String>)]) -> Vec<Value> {
    let items = response
        .get("answers")
        .and_then(Value::as_array)
        .or_else(|| response.as_array());
    questions
        .iter()
        .enumerate()
        .map(|(index, (question, _))| {
            let answer = items
                .and_then(|answers| answers.get(index))
                .map(answer_text)
                .unwrap_or_else(|| {
                    if questions.len() == 1 {
                        answer_text(response)
                    } else {
                        String::new()
                    }
                });
            json!({ "question": question, "answer": answer })
        })
        .collect()
}

pub struct ReadCurrentPageTool;

#[async_trait]
impl Tool for ReadCurrentPageTool {
    fn name(&self) -> &str {
        "read_current_page"
    }
    fn description(&self) -> &str {
        "读取宿主 WebView 当前页面快照（url/title/文本/可交互元素）"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "max_chars": { "type": "integer" } }
        })
    }
    fn domain(&self) -> &str {
        "host"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        read_page_snapshot(&input, services).await
    }
}

pub struct InteractCurrentPageTool;

#[async_trait]
impl Tool for InteractCurrentPageTool {
    fn name(&self) -> &str {
        "interact_current_page"
    }
    fn description(&self) -> &str {
        "对宿主 WebView 执行交互动作（click/input/scroll/evaluate/press_key 等）"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": { "type": "string" },
                "selector": { "type": "string" },
                "text": { "type": "string" },
                "append": { "type": "boolean" },
                "top": { "type": "number" },
                "left": { "type": "number" },
                "timeout_ms": { "type": "integer" },
                "value": { "type": "string" },
                "label": { "type": "string" },
                "index": { "type": "integer" },
                "fields": { "type": "array", "items": { "type": "object" } },
                "offset": { "type": "integer" },
                "max_chars": { "type": "integer" },
                "script": { "type": "string" },
                "key": { "type": "string" }
            },
            "required": ["action"]
        })
    }
    fn domain(&self) -> &str {
        "host"
    }
    fn permission(&self) -> &str {
        "ask"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let actions = normalize_page_actions(&input)?;
        interact_page_actions(actions, &input, services).await
    }
}

fn optional_trimmed(input: &Value, key: &str) -> Result<Option<String>> {
    match input.get(key) {
        None => Ok(None),
        Some(Value::String(value)) => {
            Ok((!value.trim().is_empty()).then(|| value.trim().to_owned()))
        }
        Some(_) => anyhow::bail!("{key} must be a string"),
    }
}

fn optional_bool(input: &Value, key: &str) -> Result<Option<bool>> {
    match input.get(key) {
        None => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => anyhow::bail!("{key} must be a boolean"),
    }
}

fn optional_u64(input: &Value, key: &str) -> Result<Option<u64>> {
    match input.get(key) {
        None => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("{key} must be a non-negative integer")),
    }
}

fn optional_i64(input: &Value, key: &str) -> Result<Option<i64>> {
    match input.get(key) {
        None => Ok(None),
        Some(value) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("{key} must be an integer")),
    }
}

fn optional_f64(input: &Value, key: &str) -> Result<Option<f64>> {
    match input.get(key) {
        None => Ok(None),
        Some(value) => {
            let number = value
                .as_f64()
                .ok_or_else(|| anyhow::anyhow!("{key} must be a number"))?;
            anyhow::ensure!(number.is_finite(), "{key} must be a finite number");
            Ok(Some(number))
        }
    }
}

fn required_string_alias<'a>(input: &'a Value, keys: &[&str], label: &str) -> Result<&'a str> {
    for key in keys {
        if let Some(value) = input.get(*key) {
            return value
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("{key} must be a string"));
        }
    }
    anyhow::bail!("{label} is required")
}

fn normalize_field(value: &Value, index: usize) -> Result<Value> {
    let mut field = page_locator(value)?;
    let value = value
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("fields[{index}] must be an object"))?;
    anyhow::ensure!(
        has_page_locator(&field),
        "fields[{index}].selector is required"
    );
    let text = ["text", "value"]
        .iter()
        .find_map(|key| value.get(*key))
        .ok_or_else(|| anyhow::anyhow!("fields[{index}].text is required"))?
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("fields[{index}].text must be a string"))?;
    let append = match value.get("append") {
        None => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => anyhow::bail!("fields[{index}].append must be a boolean"),
    };
    field["text"] = json!(text);
    field["value"] = json!(text);
    field["append"] = json!(append);
    Ok(field)
}

fn page_locator(input: &Value) -> Result<Value> {
    let mut locator = json!({});
    for key in ["selector", "ref", "name", "role", "frame"] {
        if input.get(key).is_some() {
            let value = optional_trimmed(input, key)?
                .ok_or_else(|| anyhow::anyhow!("{key} must not be empty"))?;
            locator[key] = json!(value);
        }
    }
    Ok(locator)
}

fn has_page_locator(target: &Value) -> bool {
    ["selector", "ref", "name"]
        .iter()
        .any(|key| target.get(key).is_some())
}

fn pointer_coordinates(
    input: &Value,
    x: &str,
    y: &str,
    locator: bool,
) -> Result<Option<(f64, f64)>> {
    match (optional_f64(input, x)?, optional_f64(input, y)?) {
        (None, None) if locator => Ok(None),
        (Some(x), Some(y)) if !locator && x >= 0. && y >= 0. => Ok(Some((x, y))),
        _ => {
            anyhow::bail!("Specify either an element or both non-negative coordinates {x} and {y}")
        }
    }
}

fn canonical_page_action(input: &Value) -> Result<Vec<Value>> {
    let action = required_string_alias(input, &["action", "type"], "action")?
        .trim()
        .to_owned();
    anyhow::ensure!(!action.is_empty(), "action is required");
    let mut target = page_locator(input)?;
    target["type"] = json!(action);
    let has_locator = has_page_locator(&target);
    let timeout = optional_u64(input, "timeout_ms")?
        .or(optional_u64(input, "timeoutMs")?)
        .or(optional_u64(input, "timeout")?);
    if let Some(value) = timeout {
        target["timeoutMs"] = json!(value);
    }
    match action.as_str() {
        "click" | "drag" => {
            if let Some((x, y)) = pointer_coordinates(input, "x", "y", has_locator)? {
                target["x"] = json!(x);
                target["y"] = json!(y);
            }
            if action == "drag" {
                for (key, wire) in [
                    ("to_selector", "toSelector"),
                    ("to_ref", "toRef"),
                    ("to_name", "toName"),
                    ("to_role", "toRole"),
                ] {
                    if let Some(value) = optional_trimmed(input, key)? {
                        target[wire] = json!(value);
                    }
                }
                let destination = ["toSelector", "toRef", "toName"]
                    .iter()
                    .any(|key| target.get(key).is_some());
                if let Some((x, y)) = pointer_coordinates(input, "to_x", "to_y", destination)? {
                    target["toX"] = json!(x);
                    target["toY"] = json!(y);
                }
                if let Some(ms) = optional_u64(input, "duration_ms")? {
                    anyhow::ensure!(ms <= 5000, "duration_ms exceeds 5000");
                    target["durationMs"] = json!(ms);
                }
            }
            Ok(vec![target])
        }
        "upload" => {
            anyhow::ensure!(
                target.get("selector").is_some() && target.get("frame").is_none(),
                "upload requires a top-level file input selector"
            );
            // Unlike labels, file paths must reach the native selection and
            // confirmation dialog verbatim. Trimming can name another file.
            target["files"] = match input.get("files") {
                None => json!([]),
                Some(Value::Array(files))
                    if (1..=10).contains(&files.len())
                        && files
                            .iter()
                            .all(|s| s.as_str().is_some_and(|s| !s.trim().is_empty())) =>
                {
                    json!(files)
                }
                _ => anyhow::bail!("Provide 1–10 file paths or omit files for user selection"),
            };
            Ok(vec![target])
        }
        "hover" | "focus" => {
            anyhow::ensure!(has_locator, "selector is required for {action}");
            Ok(vec![target])
        }
        "input" | "fill" => {
            anyhow::ensure!(has_locator, "selector is required for input");
            let text = required_string_alias(input, &["text", "value"], "text")?;
            target["type"] = json!("input");
            target["text"] = json!(text);
            target["value"] = json!(text);
            target["append"] = json!(optional_bool(input, "append")?.unwrap_or(false));
            Ok(vec![target])
        }
        "select" => {
            anyhow::ensure!(has_locator, "selector is required for select");
            // A select can legitimately contain an option with value="".
            for key in ["value", "label"] {
                if let Some(value) = input.get(key) {
                    anyhow::ensure!(value.is_string(), "{key} must be a string");
                    target[key] = value.clone();
                }
            }
            let index = optional_i64(input, "index")?;
            anyhow::ensure!(
                target.get("value").is_some() || target.get("label").is_some() || index.is_some(),
                "select requires value, label, or index"
            );
            if let Some(index) = index {
                target["index"] = json!(index);
            }
            Ok(vec![target])
        }
        "batch_input" => {
            let fields = input
                .get("fields")
                .ok_or_else(|| anyhow::anyhow!("fields must be an array for batch_input"))?
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("fields must be an array for batch_input"))?;
            anyhow::ensure!(!fields.is_empty(), "at least one field is required");
            anyhow::ensure!(fields.len() <= 64, "at most 64 fields are allowed");
            let fields = fields
                .iter()
                .enumerate()
                .map(|(index, field)| normalize_field(field, index))
                .collect::<Result<Vec<_>>>()?;
            Ok(vec![json!({ "type": "batch_input", "fields": fields })])
        }
        "extract" => {
            target["offset"] = json!(optional_u64(input, "offset")?.unwrap_or(0));
            target["maxChars"] = json!(optional_u64(input, "max_chars")?.unwrap_or(60_000));
            Ok(vec![target])
        }
        "evaluate" => {
            let script = required_string_alias(input, &["script", "js"], "script")?;
            target["script"] = json!(script);
            target["js"] = json!(script);
            Ok(vec![target])
        }
        "press_key" => {
            let key = input
                .get("key")
                .ok_or_else(|| anyhow::anyhow!("key is required for press_key"))?
                .as_str()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| anyhow::anyhow!("key must be a non-empty string"))?;
            target["key"] = json!(key);
            if let Some(modifiers) = input.get("modifiers") {
                target["modifiers"] = modifiers.clone();
            }
            Ok(vec![target])
        }
        "scroll" => {
            let left = optional_f64(input, "left")?;
            let top = optional_f64(input, "top")?
                .ok_or_else(|| anyhow::anyhow!("top is required for scroll"))?;
            anyhow::ensure!(
                target.get("role").is_none() || has_locator,
                "A role alone cannot identify a scroll container"
            );
            target["top"] = json!(top);
            target["dy"] = json!(top);
            // An omitted left keeps the container's current horizontal offset.
            if let Some(left) = left {
                target["left"] = json!(left);
            }
            Ok(vec![target])
        }
        "wait" => Ok(vec![
            json!({ "type": "wait", "timeoutMs": timeout.unwrap_or(0) }),
        ]),
        "find" | "wait_for" | "reload" | "navigate" | "back" | "forward" | "resize" | "emulate" => {
            for key in [
                "url", "text", "state", "limit", "reset", "width", "height", "media", "mobile",
            ] {
                if let Some(value) = input.get(key) {
                    target[key] = value.clone();
                }
            }
            for (key, wire) in [
                ("color_scheme", "colorScheme"),
                ("reduced_motion", "reducedMotion"),
                ("device_scale_factor", "deviceScaleFactor"),
                ("user_agent", "userAgent"),
                ("ignore_cache", "ignoreCache"),
            ] {
                if let Some(value) = input.get(key) {
                    target[wire] = value.clone();
                }
            }
            Ok(vec![target])
        }
        _ => anyhow::bail!("Unsupported page action: {action}"),
    }
}

pub(crate) fn normalize_page_actions(input: &Value) -> Result<Vec<Value>> {
    if let Some(raw_actions) = input.get("actions") {
        if input.get("action").is_some() || input.get("type").is_some() {
            anyhow::ensure!(
                required_string_alias(input, &["action", "type"], "action")?.trim() == "batch",
                "Only batch accepts actions"
            );
        }
        let actions = raw_actions
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("actions must be an array"))?;
        anyhow::ensure!(!actions.is_empty(), "actions must be a non-empty array");
        // Electron counts the batch envelope as one of its 64 steps.
        anyhow::ensure!(actions.len() < 64, "at most 63 batch steps are allowed");
        let mut normalized = Vec::new();
        for action in actions {
            anyhow::ensure!(
                action.get("tab_id").is_none() && action.get("tabId").is_none(),
                "Set tab_id on the entire batch"
            );
            anyhow::ensure!(
                action.get("actions").is_none(),
                "Nested batches are not supported"
            );
            let steps = canonical_page_action(action)?;
            anyhow::ensure!(
                steps.iter().all(|step| step["type"] != "upload"),
                "Upload must be a standalone action"
            );
            normalized.extend(steps);
        }
        Ok(normalized)
    } else {
        canonical_page_action(input)
    }
}

fn truncate_page_preview(result: &mut Value, max_chars: usize) {
    let page = if result.get("page").is_some() {
        result.get_mut("page")
    } else {
        Some(result)
    };
    let Some(page) = page.and_then(Value::as_object_mut) else {
        return;
    };
    let Some(text) = page.get("textPreview").and_then(Value::as_str) else {
        return;
    };
    if text.chars().count() <= max_chars {
        return;
    }
    let omitted = text.chars().count() - max_chars;
    page.insert(
        "textPreview".into(),
        Value::String(format!(
            "{}\n\n[truncated {omitted} chars]",
            text.chars().take(max_chars).collect::<String>()
        )),
    );
    page.insert("fullTextAvailable".into(), Value::Bool(false));
}

pub(crate) async fn read_page_snapshot(input: &Value, services: &ToolServices) -> Result<Value> {
    read_bound_snapshot(input, services, None).await
}

fn copy_page_tab(input: &Value, payload: &mut Value) -> Result<()> {
    if input.get("tab_id").is_some() {
        let tab =
            optional_trimmed(input, "tab_id")?.ok_or_else(|| anyhow::anyhow!("Invalid tab_id"))?;
        payload["tabId"] = json!(tab);
    }
    Ok(())
}

fn page_action_payload(input: &Value, actions: Vec<Value>) -> Result<Value> {
    let mut payload = json!({ "action": "interact", "actions": actions });
    copy_page_tab(input, &mut payload)?;
    Ok(payload)
}

fn page_read_payload(input: &Value, max_chars: usize, target: Option<&Value>) -> Result<Value> {
    let mut payload = json!({ "action": "read", "maxChars": max_chars });
    copy_page_tab(input, &mut payload)?;
    if let Some(target) = target {
        payload["expectedPageTarget"] = target.clone();
        return Ok(payload);
    }
    if let Some(mode) = optional_trimmed(input, "mode")? {
        anyhow::ensure!(
            matches!(
                mode.as_str(),
                "interactive"
                    | "article"
                    | "search_results"
                    | "screenshot"
                    | "diagnostics"
                    | "downloads"
            ),
            "Unsupported read mode: {mode}"
        );
        payload["mode"] = json!(mode);
        if mode == "screenshot" {
            for (key, wire) in [
                ("full_page", "fullPage"),
                ("max_width", "maxWidth"),
                ("quality", "quality"),
                ("format", "format"),
            ] {
                if let Some(value) = input.get(key) {
                    payload[wire] = value.clone();
                }
            }
            if let Some(ms) = optional_u64(input, "timeout_ms")?.or(optional_u64(input, "timeout")?)
            {
                payload["timeoutMs"] = json!(ms);
            }
        } else if mode == "diagnostics" {
            payload["clear"] = json!(optional_bool(input, "clear_diagnostics")?.unwrap_or(false));
        }
    }
    Ok(payload)
}

// Only the host's own receipt can pin the follow-up read. Never accept a
// webContents ID or an origin supplied in model-generated tool arguments.
async fn read_bound_snapshot(
    input: &Value,
    services: &ToolServices,
    target: Option<&Value>,
) -> Result<Value> {
    let max_chars = input
        .get("max_chars")
        .and_then(Value::as_u64)
        .unwrap_or(8_000)
        .clamp(400, 60_000) as usize;
    let stream = services.current_stream.lock().unwrap().clone();
    let payload = page_read_payload(input, max_chars, target)?;
    let mode = payload.get("mode").cloned();
    let result = tools_host_bridge(services)
        .request(&stream, "page_automation", payload, PAGE_TIMEOUT)
        .await?;
    let tab = result["pageTarget"]["tabId"]
        .as_str()
        .or_else(|| input["tab_id"].as_str())
        .map(str::to_owned);
    let mut output = page_read_output(result, mode.as_ref().and_then(Value::as_str), max_chars)?;
    if let Some(id) = tab {
        output["tab_id"] = json!(id.trim());
    }
    Ok(output)
}

fn page_read_output(mut result: Value, mode: Option<&str>, max_chars: usize) -> Result<Value> {
    ensure_page_action_succeeded(&result)?;
    if let Some(map) = result.as_object_mut() {
        map.remove("pageTarget");
    }
    match mode {
        Some("screenshot") => {
            let image = result["dataUrl"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Page screenshot unavailable"))?;
            return Ok(json!({
                "ok": true, "mode": "screenshot", "image_url": image,
                "width": result["width"], "height": result["height"], "full_page": result["fullPage"],
                "page": { "title": result["title"], "url": result["url"] }
            }));
        }
        Some("downloads") => {
            anyhow::ensure!(result["downloads"].is_array(), "Page downloads unavailable");
            return Ok(json!({"ok":true,"mode":"downloads","downloads":result["downloads"]}));
        }
        Some(mode @ ("article" | "search_results" | "diagnostics")) => {
            return Ok(json!({"ok":true,"mode":mode,"page":result}));
        }
        _ => {}
    }
    truncate_page_preview(&mut result, max_chars);
    if result.get("page").is_some() {
        if let Some(map) = result.as_object_mut() {
            map.entry("guidance").or_insert_with(|| {
                json!("Use interact_current_page for page actions and extract pagination.")
            });
        }
        Ok(result)
    } else {
        Ok(json!({
            "ok": true,
            "page": result,
            "guidance": "Use interact_current_page for page actions and extract pagination."
        }))
    }
}

pub(crate) async fn interact_page_actions(
    actions: Vec<Value>,
    input: &Value,
    services: &ToolServices,
) -> Result<Value> {
    anyhow::ensure!(!actions.is_empty(), "at least one page action is required");
    let include_snapshot = optional_bool(input, "include_snapshot")?.unwrap_or(true);
    let stream = services.current_stream.lock().unwrap().clone();
    let mut action_result = tools_host_bridge(services)
        .request(
            &stream,
            "page_automation",
            page_action_payload(input, actions)?,
            PAGE_TIMEOUT,
        )
        .await?;
    let receipt = action_result
        .as_object_mut()
        .and_then(|r| r.remove("pageTarget"));
    let tab = receipt
        .as_ref()
        .and_then(|r| r.get("tabId").filter(|id| id.is_string()))
        .or(input.get("tab_id"));
    let mut output = json!({"ok":true});
    if let Some(tab) = tab {
        output["tab_id"] = tab.clone();
    }
    // A transport-level error loses the batch receipt. Keep failed steps
    // and the completed count alongside an explicit model-facing error.
    let mut warnings = Vec::new();
    if let Err(err) = page_action_status(&action_result, &mut warnings) {
        output["ok"] = json!(false);
        output["error"] = json!(err.to_string());
        output["guidance"] =
            json!("Inspect the original tab before retrying. Never replay completed steps.");
    } else if action_result["navigationTimedOut"] == true || action_result["navigated"] == true {
        if action_result["navigationTimedOut"] == true {
            warnings.push("Navigation did not finish within the timeout.".into());
        }
        output["guidance"] = json!("Navigation started. Read the intended tab before continuing.");
    } else if include_snapshot {
        if let Some(page) = action_result.get("page").filter(|p| p.is_object()) {
            // Flutter includes its own snapshot in the same WebView batch.
            output["page"] = page.clone();
            truncate_page_preview(&mut output, 8_000);
        } else {
            let snapshot = match receipt.as_ref() {
                Some(target) if target["webContentsId"].is_null() => None,
                _ => read_bound_snapshot(&output, services, receipt.as_ref())
                    .await
                    .ok(),
            };
            if let Some(mut snapshot) = snapshot {
                output["page"] = snapshot["page"].take();
            } else {
                warnings.push(
                    "Action completed. Read the intended tab to verify the result before retrying."
                        .into(),
                );
            }
        }
    }
    if !warnings.is_empty() {
        output["warning"] = json!(warnings.join(" "));
    }
    Ok(page_interaction_output(action_result, output))
}

fn page_interaction_output(mut action_result: Value, mut output: Value) -> Value {
    // Flutter also promotes single-action fields onto the tool result.
    // Avoid duplicating large Electron extracts outside action_result.
    if let (Some(target), Some(result)) = (output.as_object_mut(), action_result.as_object_mut()) {
        target.entry("ok").or_insert(json!(true));
        let mobile = result.remove("page").is_some();
        for (key, value) in result {
            if (mobile && key != "results")
                || matches!(key.as_str(), "filled" | "skipped" | "completed")
            {
                target.entry(key.clone()).or_insert_with(|| value.clone());
            }
        }
    }
    output["action_result"] = action_result;
    output
}

fn page_action_status(result: &Value, warnings: &mut Vec<String>) -> Result<()> {
    ensure_page_action_succeeded(result)?;
    if result["type"] == "batch_input" {
        let filled = result["filled"].as_u64().unwrap_or_default();
        let skipped = result["skipped"].as_u64().unwrap_or_default();
        if skipped > 0 {
            let detail = format!("Filled {filled} field(s), skipped {skipped} field(s).");
            anyhow::ensure!(filled > 0, "{detail}");
            warnings.push(detail);
        }
    } else if let Some(steps) = result["results"].as_array() {
        for step in steps {
            page_action_status(step, warnings)?;
        }
    }
    Ok(())
}

fn ensure_page_action_succeeded(action_result: &Value) -> Result<()> {
    if action_result.get("ok").and_then(Value::as_bool) != Some(false) {
        return Ok(());
    }
    let message = action_result
        .get("error")
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty())
        .unwrap_or("page automation action failed");
    anyhow::bail!("{message}")
}

pub(crate) struct PageText {
    pub text: String,
    pub length: usize,
    pub source_length: usize,
    pub truncated: bool,
    pub tab_id: Option<String>,
}

pub(crate) async fn extract_page_text(input: &Value, services: &ToolServices) -> Result<PageText> {
    let stream = services.current_stream.lock().unwrap().clone();
    let mut action = json!({"type":"extract", "maxChars":0});
    for key in ["selector", "ref", "frame"] {
        if input.get(key).is_some() {
            action[key] = json!(optional_trimmed(input, key)?
                .ok_or_else(|| anyhow::anyhow!("{key} must not be empty"))?);
        }
    }
    let mut payload = page_action_payload(input, vec![action])?;
    let mut page = PageText {
        text: String::new(),
        length: 0,
        source_length: 0,
        truncated: false,
        tab_id: payload["tabId"].as_str().map(str::to_owned),
    };
    // Match Electron's safety cap of 100 continuations, using the web
    // engine's UTF-16 string offsets even for emoji and supplementary CJK.
    for index in 0..=100 {
        let reply = services
            .host
            .request(&stream, "page_automation", payload.clone(), PAGE_TIMEOUT)
            .await?;
        ensure_page_action_succeeded(&reply)?;
        let target = &reply["pageTarget"];
        if index == 0 {
            if let Some(tab) = target["tabId"].as_str() {
                page.tab_id = Some(tab.to_owned());
                payload["tabId"] = json!(tab);
            }
            if target["webContentsId"].as_u64().is_some_and(|id| id > 0)
                && target["origin"]
                    .as_str()
                    .is_some_and(|origin| !origin.is_empty())
            {
                payload["expectedPageTarget"] = target.clone();
            }
        } else {
            anyhow::ensure!(
                target == &payload["expectedPageTarget"],
                "The document changed during extraction. Read the intended tab again."
            );
        }
        if let Some(offset) = reply["offset"].as_u64() {
            anyhow::ensure!(
                offset == page.length as u64,
                "Page extraction returned an unexpected offset"
            );
        }
        let chunk = reply["text"].as_str().unwrap_or_default();
        anyhow::ensure!(
            index > 0 || !chunk.is_empty(),
            "No text could be extracted from the current page."
        );
        if chunk.is_empty() {
            break;
        }
        page.length += chunk.encode_utf16().count();
        page.text.push_str(chunk);
        page.source_length = page
            .source_length
            .max(page.length)
            .max(reply["totalLength"].as_u64().unwrap_or(0) as usize);
        page.truncated = page.length < page.source_length || reply["truncated"] == true;
        // Mobile hosts without a page receipt cannot bind a second request.
        // Save an explicitly partial artifact instead of mixing documents.
        if !page.truncated || payload.get("expectedPageTarget").is_none() {
            break;
        }
        payload["actions"][0]["offset"] = json!(page.length);
        payload["actions"][0]["maxChars"] = json!(60_000);
    }
    Ok(page)
}

// -------------------------------------------------------------------------
// Active terminal (shared PTY with the user's workspace terminal tab)

const TERMINAL_TIMEOUT: Duration = Duration::from_secs(30);

pub struct ReadActiveTerminalTool;

#[async_trait]
impl Tool for ReadActiveTerminalTool {
    fn name(&self) -> &str {
        "read_active_terminal"
    }
    fn description(&self) -> &str {
        "读取当前对话的激活工作区终端会话（工作目录 + 清洗后的屏幕输出尾部）。每个对话的终端相互隔离，不会读取其他对话的终端。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "lines": {
                    "type": "integer",
                    "description": "Keep only the last N non-empty output lines."
                },
                "max_chars": {
                    "type": "integer",
                    "description": "Clamp the returned text to this many characters (tail)."
                }
            }
        })
    }
    fn domain(&self) -> &str {
        "host"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let lines = optional_u64(&input, "lines")?;
        let max_chars = optional_u64(&input, "max_chars")?;
        let stream = services.current_stream.lock().unwrap().clone();
        let mut payload = json!({ "action": "read" });
        if let Some(lines) = lines {
            payload["lines"] = json!(lines);
        }
        if let Some(max_chars) = max_chars {
            payload["maxChars"] = json!(max_chars);
        }
        tools_host_bridge(services)
            .request(&stream, "terminal_automation", payload, TERMINAL_TIMEOUT)
            .await
    }
}

pub struct WriteActiveTerminalTool;

#[async_trait]
impl Tool for WriteActiveTerminalTool {
    fn name(&self) -> &str {
        "write_active_terminal"
    }
    fn description(&self) -> &str {
        "向当前对话的激活工作区终端写入内容（按对话隔离，不会影响其他对话的终端）。text 非空时逐字输入（execute=true 追加回车作为命令执行）；text 为空或缺省时不输入任何内容，仅等待 wait_ms 后返回这段时间的增量输出——轮询长时间运行的命令请用空 text 等待，不要为等待而向终端输入占位字符。"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "description": "Text to type into the terminal; with execute=true a command line. Leave empty to type nothing and just wait for new output (poll a long-running command); to send a bare Enter on an interactive prompt, pass execute=false with a single newline as text."
                },
                "execute": {
                    "type": "boolean",
                    "description": "Append a carriage return so the shell runs the line (default true). Ignored when text is empty."
                },
                "wait_ms": {
                    "type": "integer",
                    "description": "Wait this long after writing, then return the incremental output (0-120000). With empty text this is a pure wait-and-read poll."
                },
                "max_chars": {
                    "type": "integer",
                    "description": "Clamp the returned incremental output to this many characters (tail)."
                }
            }
        })
    }
    fn domain(&self) -> &str {
        "host"
    }
    fn permission(&self) -> &str {
        "ask"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let text = match input.get("text") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(text)) => text.clone(),
            Some(_) => anyhow::bail!("text must be a string"),
        };
        // Empty text types nothing: the call becomes a wait-and-read poll for
        // output of an already-running command — the only way to wait on the
        // shared terminal without typing filler keys into it.
        let wait_only = text.is_empty();
        let execute = input
            .get("execute")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let wait_ms = optional_u64(&input, "wait_ms")?
            .unwrap_or(1_500)
            .min(120_000);
        let max_chars = optional_u64(&input, "max_chars")?;
        let stream = services.current_stream.lock().unwrap().clone();
        let mut payload = json!({
            "action": "write",
            "text": text,
            "execute": if wait_only { false } else { execute },
            "waitMs": wait_ms
        });
        if let Some(max_chars) = max_chars {
            payload["maxChars"] = json!(max_chars);
        }
        // Writes may wait for output; give the host headroom over wait_ms.
        let timeout = TERMINAL_TIMEOUT + Duration::from_millis(wait_ms);
        tools_host_bridge(services)
            .request(&stream, "terminal_automation", payload, timeout)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_active_terminal_keeps_text_optional_for_wait_polls() {
        let schema = WriteActiveTerminalTool.input_schema();
        assert!(
            schema.get("required").is_none(),
            "text must stay optional so an empty-text wait-and-read poll is expressible"
        );
    }

    #[test]
    fn canonical_questions_are_normalized_as_one_batch() {
        let questions = normalize_questions(&json!({
            "questions": [
                { "question": "Mode?", "options": ["Fast", "Thorough"] },
                { "question": "Format?", "options": ["JSON"] }
            ]
        }))
        .unwrap();
        assert_eq!(questions.len(), 2);
        assert_eq!(questions[0].0, "Mode?");
        assert_eq!(questions[0].1, vec!["Fast", "Thorough"]);
        let payload = ask_user_payload(&questions);
        assert_eq!(payload["questions"].as_array().unwrap().len(), 2);
        assert_eq!(payload["question"], "Mode?");
    }

    #[test]
    fn malformed_questions_are_rejected_without_dropping_items() {
        let cases = [
            (json!({ "questions": {} }), "questions must be an array"),
            (
                json!({ "questions": [] }),
                "questions must be a non-empty array",
            ),
            (
                json!({ "questions": [42] }),
                "question[0] must be an object",
            ),
            (
                json!({ "questions": [{ "question": "Mode?", "options": "Fast" }] }),
                "question[0].options must be an array of strings",
            ),
            (
                json!({ "questions": [{ "question": "Mode?", "options": ["Fast", 42] }] }),
                "question[0].options[1] must be a string",
            ),
            (
                json!({ "questions": [{ "question": "Mode?", "options": ["  "] }] }),
                "question[0].options[0] must not be empty",
            ),
            (
                json!({ "questions": [{ "question": "Mode?", "options": [] }] }),
                "question[0] must include at least one option",
            ),
            (
                json!({ "questions": [{ "question": "Mode?", "options": ["A", "B", "C", "D", "E"] }] }),
                "question[0].options must contain at most 4 items",
            ),
            (
                json!({ "question": "Mode?", "choices": ["Fast", null] }),
                "choices[1] must be a string",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(
                normalize_questions(&input).unwrap_err().to_string(),
                expected,
                "input: {input}"
            );
        }
        let question = json!({ "question": "Mode?", "options": ["Fast"] });
        assert_eq!(
            normalize_questions(&json!({ "questions": vec![question; 5] }))
                .unwrap_err()
                .to_string(),
            "questions must contain at most 4 items"
        );
    }

    #[test]
    fn legacy_question_aliases_keep_optional_choices() {
        assert_eq!(
            normalize_questions(&json!({ "question": " Mode? " })).unwrap(),
            vec![("Mode?".to_owned(), Vec::<String>::new())]
        );
        assert_eq!(
            normalize_questions(&json!({ "question": "Mode?", "choices": [" Fast "] })).unwrap(),
            vec![("Mode?".to_owned(), vec!["Fast".to_owned()])]
        );
    }

    #[test]
    fn batch_and_legacy_host_answers_share_one_result_shape() {
        let questions = vec![
            ("Mode?".to_string(), vec!["Fast".to_string()]),
            ("Format?".to_string(), vec!["JSON".to_string()]),
        ];
        let batch = normalize_answers(
            &json!([
                { "selectedOption": "Fast", "customAnswer": null },
                { "selectedOption": null, "customAnswer": "Markdown" }
            ]),
            &questions,
        );
        assert_eq!(batch[0]["answer"], "Fast");
        assert_eq!(batch[1]["answer"], "Markdown");

        let legacy = normalize_answers(
            &json!({ "answer": "Careful" }),
            &[("Mode?".to_string(), vec!["Careful".to_string()])],
        );
        assert_eq!(legacy[0]["answer"], "Careful");
    }

    #[test]
    fn native_page_routing_keeps_tab_and_mode_but_not_model_supplied_guest_ids() {
        let input = json!({
            "tab_id": " tab-x ", "mode": "screenshot", "full_page": true, "max_width": 900,
            "timeout_ms": 7200, "expectedPageTarget": {"webContentsId":99}
        });
        assert_eq!(
            page_read_payload(&input, 400, None).unwrap(),
            json!({
                "action": "read", "tabId": "tab-x", "mode": "screenshot", "maxChars": 400,
                "fullPage": true, "maxWidth": 900, "timeoutMs": 7200
            })
        );
        let target = json!({"tabId":"tab-x","webContentsId":7,"origin":"https://example.org"});
        let pinned = page_read_payload(&input, 400, Some(&target)).unwrap();
        assert_eq!(pinned["expectedPageTarget"], target);
        assert!(pinned.get("mode").is_none());
        let raw = json!({"dataUrl":"data:image/png;base64,AAA","pageTarget":target});
        let image = page_read_output(raw, Some("screenshot"), 400).unwrap();
        assert_eq!(image["image_url"], "data:image/png;base64,AAA");
        assert!(!image.to_string().contains("webContentsId"));
        let raw = json!({"textPreview":"hello","pageTarget":target});
        let page = page_read_output(raw, None, 400).unwrap();
        assert_eq!(page["page"]["textPreview"], "hello");
        assert!(!page.to_string().contains("pageTarget"));
        assert!(page_read_payload(&json!({"tab_id":""}), 400, None).is_err());
    }

    #[test]
    fn native_pointer_actions_are_bound_to_one_tab_and_upload_is_standalone() {
        let input = json!({"tab_id":"a","action":"batch","actions":[
            {"action":"click","x":0,"y":12},
            {"action":"drag","frame":"#frame","ref":"e1","to_name":"End","duration_ms":500},
            {"action":"wait_for","text":["done","completed"],"timeout_ms":800}
        ]});
        let actions = normalize_page_actions(&input).unwrap();
        let payload = page_action_payload(&input, actions).unwrap();
        assert_eq!(payload["tabId"], "a");
        assert_eq!(payload["actions"][0]["x"], 0.0);
        assert_eq!(
            payload["actions"][1],
            json!({
                "type":"drag","frame":"#frame","ref":"e1","toName":"End","durationMs":500
            })
        );
        assert_eq!(payload["actions"][2]["timeoutMs"], 800);
        let upload = json!({"action":"upload","selector":"#file"});
        assert_eq!(
            normalize_page_actions(&upload).unwrap()[0]["files"],
            json!([])
        );
        for invalid in [
            json!({"action":"click","x":2}),
            json!({"action":"drag","x":2,"y":2,"ref":"e1","to_ref":"e2"}),
            json!({"actions":[upload]}),
            json!({"actions":[{"action":"click","ref":"e1","tab_id":"b"}]}),
        ] {
            assert!(normalize_page_actions(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn canonical_batch_input_remains_one_action_with_normalized_fields() {
        let actions = normalize_page_actions(&json!({
            "action": "batch_input",
            "fields": [
                { "selector": "#name", "text": "Ada" },
                { "selector": "#team", "text": "Core", "append": true }
            ]
        }))
        .unwrap();
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0]["type"], "batch_input");
        assert_eq!(actions[0]["fields"][0]["text"], "Ada");
        assert_eq!(actions[0]["fields"][0]["value"], "Ada");
        assert_eq!(actions[0]["fields"][1]["append"], true);
    }

    #[test]
    fn canonical_scroll_and_evaluate_include_mobile_aliases() {
        let scroll =
            normalize_page_actions(&json!({ "action": "scroll", "frame":"#preview", "top": 240 }))
                .unwrap();
        assert_eq!(scroll[0]["dy"], 240.0);
        assert_eq!(scroll[0]["frame"], "#preview");
        assert!(scroll[0].get("left").is_none());
        let evaluate = normalize_page_actions(
            &json!({ "action": "evaluate", "script": "document.title", "timeout":1234 }),
        )
        .unwrap();
        assert_eq!(evaluate[0]["js"], "document.title");
        assert_eq!(evaluate[0]["timeoutMs"], 1234);
    }

    #[test]
    fn page_actions_keep_exact_values_and_reject_ambiguous_batches() {
        let option =
            normalize_page_actions(&json!({"action":"select","ref":"e1","value":""})).unwrap();
        assert_eq!(option[0]["value"], "");
        let upload = normalize_page_actions(
            &json!({"action":"upload","selector":"#file","files":["/tmp/report "]}),
        )
        .unwrap();
        assert_eq!(upload[0]["files"], json!(["/tmp/report "]));
        for invalid in [
            json!({"action":"scroll", "left": 1}),
            json!({"action":"scroll","role":"list","top":20}),
            json!({"action":"click","actions":[{"type":"input","ref":"e1","text":"x"}]}),
            json!({"actions":[{"action":"click","ref":"e1","tabId":"b"}]}),
            json!({"actions":[{"action":"click","ref":"e1","actions":[]}]}),
        ] {
            assert!(normalize_page_actions(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn malformed_page_actions_are_rejected_without_defaulting() {
        let cases = [
            (json!({ "actions": {} }), "actions must be an array"),
            (json!({ "actions": null }), "actions must be an array"),
            (
                json!({ "actions": [] }),
                "actions must be a non-empty array",
            ),
            (
                json!({ "action": "scroll", "top": "100" }),
                "top must be a number",
            ),
            (
                json!({ "action": "scroll", "left": false }),
                "left must be a number",
            ),
            (
                json!({ "action": "wait", "timeout_ms": "100" }),
                "timeout_ms must be a non-negative integer",
            ),
            (
                json!({ "action": "wait", "timeout_ms": -1 }),
                "timeout_ms must be a non-negative integer",
            ),
            (
                json!({ "action": "wait", "timeoutMs": "100" }),
                "timeoutMs must be a non-negative integer",
            ),
            (
                json!({ "action": "select", "selector": "#mode", "index": "1" }),
                "index must be an integer",
            ),
            (
                json!({ "action": "select", "selector": "#mode", "index": 1.5 }),
                "index must be an integer",
            ),
            (
                json!({ "action": "input", "selector": "#name", "text": "Ada", "append": "true" }),
                "append must be a boolean",
            ),
            (
                json!({ "action": "extract", "offset": "100" }),
                "offset must be a non-negative integer",
            ),
            (
                json!({ "action": "extract", "max_chars": null }),
                "max_chars must be a non-negative integer",
            ),
            (
                json!({ "action": "evaluate", "script": 42 }),
                "script must be a string",
            ),
            (
                json!({ "action": "press_key", "key": false }),
                "key must be a non-empty string",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(
                normalize_page_actions(&input).unwrap_err().to_string(),
                expected,
                "input: {input}"
            );
        }
    }

    #[test]
    fn malformed_batch_fields_report_the_invalid_item() {
        let cases = [
            (
                json!({ "action": "batch_input", "fields": {} }),
                "fields must be an array for batch_input",
            ),
            (
                json!({ "action": "batch_input", "fields": [] }),
                "at least one field is required",
            ),
            (
                json!({ "action": "batch_input", "fields": [
                    { "selector": "#name", "text": "Ada" }, 42
                ] }),
                "fields[1] must be an object",
            ),
            (
                json!({ "action": "batch_input", "fields": [
                    { "selector": "#name", "text": "Ada", "append": "true" }
                ] }),
                "fields[0].append must be a boolean",
            ),
            (
                json!({ "action": "batch_input", "fields": [
                    { "selector": "#name", "text": 42 }
                ] }),
                "fields[0].text must be a string",
            ),
            (
                json!({ "action": "batch_input", "fields": [
                    { "selector": "#name", "value": null }
                ] }),
                "fields[0].text must be a string",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(
                normalize_page_actions(&input).unwrap_err().to_string(),
                expected,
                "input: {input}"
            );
        }
    }

    #[test]
    fn canonical_and_mobile_action_aliases_keep_valid_defaults() {
        let actions = normalize_page_actions(&json!({ "actions": [
            { "type": "fill", "selector": "#name", "value": "" },
            { "type": "scroll", "top": -12.5 },
            { "type": "wait", "timeoutMs": 100 },
            { "type": "select", "selector": "#mode", "index": 0 },
            { "type": "extract" },
            { "type": "evaluate", "js": "document.title" }
        ] }))
        .unwrap();
        assert_eq!(actions.len(), 6);
        assert_eq!(actions[0]["type"], "input");
        assert_eq!(actions[0]["text"], "");
        assert_eq!(actions[0]["value"], "");
        assert_eq!(actions[0]["append"], false);
        assert_eq!(actions[1]["top"], -12.5);
        assert_eq!(actions[1]["dy"], -12.5);
        assert!(actions[1].get("left").is_none());
        assert_eq!(actions[2]["timeoutMs"], 100);
        assert_eq!(actions[3]["index"], 0);
        assert_eq!(actions[4]["offset"], 0);
        assert_eq!(actions[4]["maxChars"], 60_000);
        assert_eq!(actions[5]["script"], "document.title");
        assert_eq!(actions[5]["js"], "document.title");
    }

    #[test]
    fn failed_host_page_action_is_a_tool_error() {
        let error = ensure_page_action_succeeded(&json!({
            "ok": false,
            "error": "Element not found: #missing"
        }))
        .unwrap_err();
        assert!(error.to_string().contains("Element not found"));
    }

    #[test]
    fn batch_result_counts_are_promoted_to_the_tool_result() {
        let output = page_interaction_output(
            json!({
                "ok": true,
                "type": "batch_input",
                "filled": 2,
                "skipped": 1,
                "results": []
            }),
            json!({ "page": { "title": "Form" } }),
        );
        assert_eq!(output["filled"], 2);
        assert_eq!(output["skipped"], 1);
        assert_eq!(output["action_result"]["type"], "batch_input");
        assert_eq!(output["page"]["title"], "Form");
    }
}
