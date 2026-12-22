//! 全栈项目工具（desktop 域）：create/dev_start/dev_stop/list/status。

use super::{require_str, Tool, ToolServices};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::{
    collections::BTreeMap,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

pub struct ProjectCreateTool;

fn object_argument(
    input: &Value,
    key: &str,
    allow_missing_or_null: bool,
) -> Result<Map<String, Value>> {
    let Some(value) = input.get(key) else {
        anyhow::ensure!(
            allow_missing_or_null,
            "create_project 的 {key} 参数必须是 JSON 对象"
        );
        return Ok(Map::new());
    };
    if value.is_null() && allow_missing_or_null {
        return Ok(Map::new());
    }

    let mut current = value.clone();
    for _ in 0..3 {
        if let Some(object) = current.as_object() {
            return Ok(object.clone());
        }
        let Some(text) = current.as_str() else {
            break;
        };
        let text = text.trim();
        if !text.starts_with('{') {
            break;
        }
        current = serde_json::from_str(text).map_err(|error| {
            anyhow::anyhow!("create_project 的 {key} 参数不是有效 JSON 对象: {error}")
        })?;
    }

    anyhow::bail!("create_project 的 {key} 参数必须是 JSON 对象")
}

fn project_files(input: &Value, development_mode: bool) -> Result<Map<String, Value>> {
    let files = object_argument(input, "files", development_mode)?;
    anyhow::ensure!(
        development_mode || !files.is_empty(),
        "create_project 的 files 参数至少要包含一个文件。"
    );
    for (file_path, content) in &files {
        anyhow::ensure!(
            !file_path.trim().is_empty(),
            "create_project 的 files 参数包含空文件路径。"
        );
        let normalized = file_path.replace('\\', "/");
        anyhow::ensure!(
            !normalized.starts_with('/')
                && !normalized.contains('\0')
                && !normalized.split('/').any(|part| part == "..")
                && !Path::new(file_path).components().any(|component| {
                    matches!(
                        component,
                        std::path::Component::ParentDir
                            | std::path::Component::RootDir
                            | std::path::Component::Prefix(_)
                    )
                }),
            "create_project 的文件路径不允许越出项目目录: {file_path}"
        );
        anyhow::ensure!(
            content.is_string(),
            "create_project 的 files[\"{file_path}\"] 必须是完整文件内容字符串。"
        );
    }
    Ok(files)
}

fn project_type(input: &Value) -> Result<&str> {
    let value = require_str(input, "type")?;
    anyhow::ensure!(
        matches!(value, "frontend" | "backend" | "fullstack"),
        "create_project 的 type 必须是 frontend、backend 或 fullstack。"
    );
    Ok(value)
}

fn package_has_next(files: &Map<String, Value>) -> bool {
    files
        .get("package.json")
        .and_then(Value::as_str)
        .and_then(|content| serde_json::from_str::<Value>(content).ok())
        .map(|package| {
            ["dependencies", "devDependencies"].into_iter().any(|key| {
                package
                    .get(key)
                    .and_then(Value::as_object)
                    .map(|entries| entries.contains_key("next"))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

const AI_MANIFEST_PATH: &str = ".worldbase/app-capabilities.json";
const AI_INTEGRATION_DOC_PATH: &str = "AI_INTEGRATION.md";
const AI_CONTRACT_TEST_PATH: &str = "tests/capability_contract/example.test.mjs";

fn ai_application_status(root: &Path) -> Value {
    let manifest_path = root.join(AI_MANIFEST_PATH);
    if !manifest_path.is_file() {
        return json!({
            "status": "upgrade_available",
            "manifestPath": AI_MANIFEST_PATH,
            "errors": [],
            "recommendedAction": "upgrade_project",
        });
    }

    match worldbase_project_runtime::load_manifest(root) {
        Ok(Some(manifest)) => {
            let capability_ids = manifest
                .capabilities
                .iter()
                .map(|capability| capability.id.clone())
                .collect::<Vec<_>>();
            let capability_details = manifest
                .capabilities
                .iter()
                .map(|capability| {
                    json!({
                        "id": capability.id,
                        "title": capability.title,
                        "description": capability.description,
                        "risk": capability.risk,
                        "permissions": capability.permissions,
                        "dataScopes": capability.data_scopes,
                        "sideEffects": capability.side_effects,
                        "idempotent": capability.idempotent,
                        "deadlineMs": capability.deadline_ms,
                    })
                })
                .collect::<Vec<_>>();
            let ai_ready =
                manifest.ai_integration.as_deref() != Some("none") && !capability_ids.is_empty();
            json!({
                "status": if ai_ready { "ready" } else { "disabled" },
                "manifestPath": AI_MANIFEST_PATH,
                "appId": manifest.app.id,
                "capabilities": capability_ids,
                "capabilityDetails": capability_details,
                "errors": [],
                "recommendedAction": if ai_ready { "none" } else { "review_ai_integration" },
            })
        }
        Ok(None) => json!({
            "status": "upgrade_available",
            "manifestPath": AI_MANIFEST_PATH,
            "errors": [],
            "recommendedAction": "upgrade_project",
        }),
        Err(error) => json!({
            "status": "invalid",
            "manifestPath": AI_MANIFEST_PATH,
            "errors": [format!("{error:#}")],
            "recommendedAction": "upgrade_project",
        }),
    }
}

/// Repair well-known legacy capability-risk values in place. Custom fields,
/// capability IDs and operation names are preserved; unknown values still fail
/// strict manifest validation and are surfaced to the model.
fn repair_legacy_capability_risks(root: &Path, dry_run: bool) -> Result<Vec<String>> {
    let manifest_path = root.join(AI_MANIFEST_PATH);
    if !manifest_path.is_file() {
        return Ok(Vec::new());
    }
    let mut manifest: Value = serde_json::from_str(
        &std::fs::read_to_string(&manifest_path)
            .map_err(|error| anyhow::anyhow!("read {AI_MANIFEST_PATH}: {error}"))?,
    )
    .map_err(|error| anyhow::anyhow!("parse {AI_MANIFEST_PATH}: {error}"))?;
    let mut repairs = Vec::new();
    if let Some(capabilities) = manifest
        .get_mut("capabilities")
        .and_then(Value::as_array_mut)
    {
        for capability in capabilities {
            let Some(record) = capability.as_object_mut() else {
                continue;
            };
            let Some(current) = record
                .get("risk")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
            else {
                continue;
            };
            let normalized = match current.as_str() {
                "write" | "writeReversible" => "write_reversible",
                "destructive" | "delete" | "writeDestructive" => "write_destructive",
                "external" | "externalEffect" => "external_effect",
                _ => continue,
            };
            let capability_id = record
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("<unknown>")
                .to_string();
            record.insert("risk".into(), Value::String(normalized.into()));
            repairs.push(format!("{capability_id}: risk {current} -> {normalized}"));
        }
    }
    if !repairs.is_empty() && !dry_run {
        std::fs::write(
            &manifest_path,
            format!("{}\n", serde_json::to_string_pretty(&manifest)?),
        )
        .map_err(|error| anyhow::anyhow!("write {AI_MANIFEST_PATH}: {error}"))?;
    }
    Ok(repairs)
}

fn ai_integration_enabled(input: &Value) -> Result<bool> {
    match input.get("ai_integration") {
        None | Some(Value::Null) => Ok(true),
        Some(Value::Bool(enabled)) => Ok(*enabled),
        Some(Value::String(value)) => match value.trim().to_ascii_lowercase().as_str() {
            "" | "true" | "enabled" | "on" => Ok(true),
            "false" | "none" | "disabled" | "off" => Ok(false),
            other => anyhow::bail!(
                "create_project 的 ai_integration 必须是布尔值或 \"none\"，收到: {other}"
            ),
        },
        Some(_) => anyhow::bail!("create_project 的 ai_integration 必须是布尔值或 \"none\""),
    }
}

fn ai_integration_note(input: &Value) -> Option<String> {
    input
        .get("ai_integration_note")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|note| !note.is_empty())
        .map(ToOwned::to_owned)
}

fn scaffold_requested(input: &Value) -> bool {
    ["template", "entities", "features"]
        .iter()
        .any(|key| input.get(*key).is_some_and(|value| !value.is_null()))
}

fn string_array_argument(input: &Value, key: &str) -> Result<Option<Vec<String>>> {
    let Some(value) = input.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(items) = value.as_array() else {
        anyhow::bail!("参数 {key} 必须是字符串数组。");
    };
    let mut values = Vec::with_capacity(items.len());
    for item in items {
        let Some(text) = item.as_str() else {
            anyhow::bail!("参数 {key} 必须是字符串数组。");
        };
        let text = text.trim();
        if !text.is_empty() && !values.iter().any(|existing| existing == text) {
            values.push(text.to_string());
        }
    }
    Ok(Some(values))
}

fn entity_specs(input: &Value) -> Result<Vec<worldbase_scaffold::EntitySpec>> {
    let Some(value) = input.get("entities") else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(entries) = value.as_array() else {
        anyhow::bail!("create_project 的 entities 参数必须是对象数组。");
    };
    let mut entities = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(object) = entry.as_object() else {
            anyhow::bail!("create_project 的 entities 每一项必须是对象。");
        };
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        anyhow::ensure!(
            !name.is_empty(),
            "create_project 的 entities 每一项必须包含非空 name。"
        );
        let table = object
            .get("table")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|table| !table.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| worldbase_scaffold::EntitySpec::default_table(name));
        let mut fields = Vec::new();
        if let Some(field_entries) = object.get("fields").and_then(Value::as_array) {
            for field_entry in field_entries {
                let Some(field) = field_entry.as_object() else {
                    anyhow::bail!("create_project 的实体 {name} 的 fields 每一项必须是对象。");
                };
                let field_name = field
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or_default();
                anyhow::ensure!(
                    !field_name.is_empty(),
                    "create_project 的实体 {name} 存在空字段名。"
                );
                fields.push(worldbase_scaffold::FieldSpec {
                    name: field_name.to_string(),
                    field_type: field
                        .get("type")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .unwrap_or("text")
                        .to_string(),
                    required: field
                        .get("required")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    primary_key: field
                        .get("primaryKey")
                        .or_else(|| field.get("primary_key"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    default_sql: field
                        .get("defaultSql")
                        .or_else(|| field.get("default_sql"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                });
            }
        }
        if !fields
            .iter()
            .any(|field| field.primary_key || field.name == "id")
        {
            fields.insert(
                0,
                worldbase_scaffold::FieldSpec {
                    name: "id".to_string(),
                    field_type: "text".to_string(),
                    required: true,
                    primary_key: true,
                    default_sql: None,
                },
            );
        }
        entities.push(worldbase_scaffold::EntitySpec {
            name: name.to_string(),
            table,
            fields,
        });
    }
    Ok(entities)
}

fn default_scaffold_features(
    entities: &[worldbase_scaffold::EntitySpec],
    ai_integration: bool,
) -> Vec<String> {
    let mut features = vec![
        "core".to_string(),
        "data".to_string(),
        "crud-ui".to_string(),
    ];
    if ai_integration {
        features.push("ai".to_string());
    }
    if !entities.is_empty() {
        features.push("search".to_string());
    }
    features
}

fn scaffold_input(
    project_id: &str,
    name: &str,
    project_type: &str,
    input: &Value,
    entities: Vec<worldbase_scaffold::EntitySpec>,
    ai_integration: bool,
    ai_integration_note: Option<String>,
    development_mode: bool,
) -> Result<worldbase_scaffold::ScaffoldInput> {
    let template = input
        .get("template")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|template| !template.is_empty())
        .unwrap_or(worldbase_scaffold::DEFAULT_TEMPLATE)
        .to_string();
    let features = string_array_argument(input, "features")?
        .unwrap_or_else(|| default_scaffold_features(&entities, ai_integration));
    Ok(worldbase_scaffold::ScaffoldInput {
        project_id: project_id.to_string(),
        name: name.to_string(),
        project_type: project_type.to_string(),
        template,
        entities,
        features,
        ai_integration,
        ai_integration_note,
        development_mode,
    })
}

fn scaffold_uses_typescript(files: &Map<String, Value>, meta: &Map<String, Value>) -> bool {
    if files.keys().any(|path| {
        Path::new(path)
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| matches!(extension, "ts" | "tsx" | "mts" | "cts"))
    }) {
        return true;
    }
    if meta
        .get("framework")
        .and_then(Value::as_str)
        .is_some_and(|framework| framework.eq_ignore_ascii_case("nextjs"))
    {
        return true;
    }
    let Some(package) = files
        .get("package.json")
        .and_then(Value::as_str)
        .and_then(|content| serde_json::from_str::<Value>(content).ok())
    else {
        return true;
    };
    ["dependencies", "devDependencies"].into_iter().any(|key| {
        package
            .get(key)
            .and_then(Value::as_object)
            .map(|entries| entries.contains_key("typescript") || entries.contains_key("next"))
            .unwrap_or(false)
    })
}

fn example_capability_manifest(
    project_id: &str,
    name: &str,
    project_type: &str,
    enabled: bool,
) -> Value {
    let app_id = format!("worldbase.local.{project_id}");
    let capabilities = if enabled {
        json!([{
            "id": "example.search",
            "title": "Search example records",
            "description": "Search the application's example domain records with a text query.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "minLength": 1 }
                },
                "required": ["query"],
                "additionalProperties": false
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "title": { "type": "string" }
                            },
                            "required": ["id", "title"],
                            "additionalProperties": false
                        }
                    },
                    "total": { "type": "integer", "minimum": 0 }
                },
                "required": ["items", "total"],
                "additionalProperties": false
            },
            "operation": "example.search",
            "risk": "read",
            "permissions": [],
            "dataScopes": ["project"],
            "sideEffects": false,
            "idempotent": true,
            "deadlineMs": 5000
        }])
    } else {
        json!([])
    };

    let mut manifest = json!({
        "schemaVersion": 1,
        "app": {
            "id": app_id,
            "name": name,
            "version": "0.1.0",
            "description": format!("{name} ({project_type}) application capability manifest"),
            "tags": [project_type],
            "platforms": ["desktop"],
            "trustLevel": "untrusted"
        },
        "runtime": {
            "kind": "managed_project",
            "activation": "on-demand"
        },
        "capabilities": capabilities
    });
    if !enabled {
        manifest["aiIntegration"] = Value::String("none".into());
    }
    manifest
}

fn ai_integration_document(
    name: &str,
    app_id: &str,
    extension: &str,
    enabled: bool,
    note: Option<&str>,
) -> String {
    if !enabled {
        let reason = note.unwrap_or("该应用为纯展示应用，没有需要暴露给 AI 的业务操作。");
        return format!(
            "# AI Integration\n\n\
应用：{name}（`{app_id}`）\n\n\
AI 接入状态：`aiIntegration: \"none\"`\n\n\
## 原因\n\n\
{reason}\n\n\
## 何时使用\n\n\
无。该应用不声明任何 capability，AI 不应尝试通过界面自动化替代业务操作。\n\n\
## 后续接入\n\n\
在 `.worldbase/app-capabilities.json` 中增加 capability 和严格 schema，\
补充 `src/domain` 业务 service 与 `src/ai` 适配层，并重新生成 capability contract test。\n"
        );
    }

    let note_section = note
        .map(|note| format!("\n## 补充说明\n\n{note}\n"))
        .unwrap_or_default();
    format!(
        "# AI Integration\n\n\
应用：{name}（`{app_id}`）\n\n\
## 自然语言用法\n\n\
用户可以直接用业务语言请求，例如“在 {name} 里搜索和示例相关的记录”。\
宿主把自然语言意图映射到稳定 capability `example.search`，AI 不需要理解页面、状态管理或数据库布局。\n\n\
## 何时使用\n\n\
- 需要按关键词查询应用内的示例业务记录时。\n\
- 调用方已有明确的非空查询文本，并期望得到结构化结果时。\n\n\
## 何时不要使用\n\n\
- 查询为空或意图不明确时，应先向用户澄清。\n\
- 需要写入、删除或触发外部副作用的任务不应使用该只读 capability。\n\
- 不要用界面自动化替代已经声明的业务 operation。\n\n\
## 前置条件\n\n\
- 应用已启动，并通过 `worldbase app validate .` 校验 manifest。\n\
- 宿主已按 manifest allowlist 授权 `example.search`。\n\n\
## 典型输入\n\n\
- 一个非空的 `query` 字符串，例如“示例”。\n\n\
## 典型结果\n\n\
- `items`：匹配的记录数组，每项包含 `id` 和 `title`。\n\
- `total`：匹配记录数量。\n\n\
## 实现位置\n\n\
- 领域逻辑：`src/domain/example-service.{extension}`\n\
- AI 适配层：`src/ai/capabilities.{extension}`\n\
- Manifest：`.worldbase/app-capabilities.json`\n\
- 契约测试：`tests/capability_contract/example.test.mjs`\n{note_section}\n\
## 校验\n\n\
```bash\nworldbase app validate .\n```\n"
    )
}

fn write_scaffold_files(root: &Path, files: &Map<String, Value>) -> Result<()> {
    for (relative_path, content) in files {
        let content = content
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("generated file {relative_path} must be a string"))?;
        let target = root.join(relative_path);
        if target.exists() {
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&target, content)
            .map_err(|error| anyhow::anyhow!("write {}: {error}", target.display()))?;
    }
    Ok(())
}

fn ai_scaffold_files(
    project_id: &str,
    name: &str,
    project_type: &str,
    files: &Map<String, Value>,
    meta: &Map<String, Value>,
    enabled: bool,
    note: Option<&str>,
) -> Result<Map<String, Value>> {
    let typescript = scaffold_uses_typescript(files, meta);
    let extension = if typescript { "ts" } else { "js" };
    let app_id = format!("worldbase.local.{project_id}");
    let manifest = example_capability_manifest(project_id, name, project_type, enabled);
    let manifest = format!("{}\n", serde_json::to_string_pretty(&manifest)?);

    let mut generated = Map::new();
    generated.insert(AI_MANIFEST_PATH.into(), Value::String(manifest));
    generated.insert(
        AI_INTEGRATION_DOC_PATH.into(),
        Value::String(ai_integration_document(
            name, &app_id, extension, enabled, note,
        )),
    );
    if !enabled {
        return Ok(generated);
    }

    let domain = if typescript {
        r#"export interface ExampleSearchInput {
  query: string;
}

export interface ExampleSearchItem {
  id: string;
  title: string;
}

export interface ExampleSearchResult {
  items: ExampleSearchItem[];
  total: number;
}

const EXAMPLE_ITEMS: ExampleSearchItem[] = [
  { id: "example-1", title: "Example invoice" },
  { id: "example-2", title: "Example note" },
];

export function searchExamples(input: ExampleSearchInput): ExampleSearchResult {
  const query = (input?.query ?? "").trim().toLowerCase();
  const items = query
    ? EXAMPLE_ITEMS.filter((item) => item.title.toLowerCase().includes(query))
    : [...EXAMPLE_ITEMS];
  return { items, total: items.length };
}
"#
    } else {
        r#"const EXAMPLE_ITEMS = [
  { id: "example-1", title: "Example invoice" },
  { id: "example-2", title: "Example note" },
];

function searchExamples(input) {
  const query = (input?.query ?? "").trim().toLowerCase();
  const items = query
    ? EXAMPLE_ITEMS.filter((item) => item.title.toLowerCase().includes(query))
    : [...EXAMPLE_ITEMS];
  return { items, total: items.length };
}

module.exports = { searchExamples };
"#
    };
    generated.insert(
        format!("src/domain/example-service.{extension}"),
        Value::String(domain.into()),
    );

    let adapter = if typescript {
        r#"import {
  searchExamples,
  type ExampleSearchInput,
  type ExampleSearchResult,
} from "../domain/example-service";

export interface CapabilityCallContext {
  requestId: string;
  signal?: AbortSignal;
}

export interface AppCapability<TInput, TOutput> {
  id: string;
  invoke(input: TInput, context: CapabilityCallContext): Promise<TOutput>;
}

function assertSearchInput(input: unknown): ExampleSearchInput {
  if (
    !input ||
    typeof input !== "object" ||
    typeof (input as ExampleSearchInput).query !== "string"
  ) {
    throw new Error("example.search expects { query: string }");
  }
  return input as ExampleSearchInput;
}

export const capabilities: Record<string, AppCapability<unknown, unknown>> = {
  "example.search": {
    id: "example.search",
    async invoke(input, _context): Promise<ExampleSearchResult> {
      return searchExamples(assertSearchInput(input));
    },
  },
};

export async function invokeCapability(
  capabilityId: string,
  input: unknown,
  context: CapabilityCallContext,
): Promise<unknown> {
  const capability = capabilities[capabilityId];
  if (!capability) {
    throw new Error(`unknown capability: ${capabilityId}`);
  }
  return capability.invoke(input, context);
}
"#
    } else {
        r#"const { searchExamples } = require("../domain/example-service");

function assertSearchInput(input) {
  if (!input || typeof input !== "object" || typeof input.query !== "string") {
    throw new Error("example.search expects { query: string }");
  }
  return input;
}

const capabilities = {
  "example.search": {
    id: "example.search",
    async invoke(input, _context) {
      return searchExamples(assertSearchInput(input));
    },
  },
};

async function invokeCapability(capabilityId, input, context) {
  const capability = capabilities[capabilityId];
  if (!capability) {
    throw new Error(`unknown capability: ${capabilityId}`);
  }
  return capability.invoke(input, context);
}

module.exports = { capabilities, invokeCapability };
"#
    };
    generated.insert(
        format!("src/ai/capabilities.{extension}"),
        Value::String(adapter.into()),
    );

    let contract_test = r#"import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(
  await readFile(new URL("../../.worldbase/app-capabilities.json", import.meta.url), "utf8"),
);

test("example.search is declared with a read-only contract", () => {
  const capability = manifest.capabilities.find((entry) => entry.id === "example.search");
  assert.ok(capability, "example.search is declared");
  assert.equal(capability.risk, "read");
  assert.equal(capability.sideEffects, false);
  assert.equal(capability.inputSchema.type, "object");
  assert.deepEqual(capability.inputSchema.required, ["query"]);
});

test.skip("example.search returns a structured result", async () => {
  const adapter = await import("__ADAPTER_MODULE__");
  const capabilities = adapter.capabilities ?? adapter.default?.capabilities;
  const result = await capabilities["example.search"].invoke(
    { query: "example" },
    { requestId: "contract-test" },
  );
  assert.ok(Array.isArray(result.items));
  assert.equal(result.total, result.items.length);
});
"#;
    let adapter_module = format!("../../src/ai/capabilities.{extension}");
    generated.insert(
        AI_CONTRACT_TEST_PATH.into(),
        Value::String(contract_test.replace("__ADAPTER_MODULE__", &adapter_module)),
    );

    Ok(generated)
}

const MAX_PROJECT_SLUG_LENGTH: usize = 20;
const PROJECT_ID_HASH_LENGTH: usize = 8;

/// Generate the same filesystem-safe project ID shape as Electron's
/// `tool-create-project`: ASCII slug plus a short SHA-1 suffix, or a longer
/// hash-only ID for names that contain no Latin characters.
fn generate_project_id(name: &str) -> String {
    let normalized_name: String = name
        .nfkd()
        .filter(|character| !('\u{0300}'..='\u{036f}').contains(character))
        .collect();
    let mut slug = String::new();
    let mut pending_separator = false;
    for character in normalized_name.chars() {
        if character.is_ascii_alphanumeric() {
            if pending_separator && !slug.is_empty() {
                slug.push('_');
            }
            pending_separator = false;
            slug.push(character.to_ascii_lowercase());
        } else {
            pending_separator = true;
        }
        if slug.len() >= MAX_PROJECT_SLUG_LENGTH {
            break;
        }
    }
    if slug.len() > MAX_PROJECT_SLUG_LENGTH {
        slug.truncate(MAX_PROJECT_SLUG_LENGTH);
    }
    while slug.ends_with('_') {
        slug.pop();
    }

    let nonce = Uuid::new_v4().to_string();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let digest = |length: usize| {
        let mut hasher = Sha1::new();
        hasher.update(format!("{name}:{now}:{nonce}"));
        let hex = format!("{:x}", hasher.finalize());
        hex[..length].to_string()
    };
    if slug.is_empty() {
        format!("proj_{}", digest(MAX_PROJECT_SLUG_LENGTH))
    } else {
        format!("proj_{slug}_{}", digest(PROJECT_ID_HASH_LENGTH))
    }
}

fn metadata_project_value(services: &ToolServices, project_id: &str) -> Value {
    services
        .projects
        .project_meta(project_id)
        .unwrap_or_else(|_| json!({ "id": project_id }))
}

/// Describe the WorldBase local application a scaffold plan produces. This is
/// pure information: nothing is started, registered, or health-checked here.
fn application_info(project_id: &str, plan_meta: &Value, ai_status: &Value) -> Value {
    let ai_integration = plan_meta.get("aiIntegration");
    let ai_enabled = ai_integration
        .and_then(|value| value.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let capabilities = ai_integration
        .and_then(|value| value.get("capabilities"))
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let status = ai_status
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("upgrade_available");
    let actual_capabilities = ai_status
        .get("capabilities")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| capabilities.into_iter().map(Value::String).collect());
    json!({
        "appId": ai_status
            .get("appId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("worldbase.local.{project_id}")),
        "status": status,
        "registered": matches!(status, "ready" | "disabled"),
        "enabled": status == "ready" && ai_enabled,
        "capabilities": actual_capabilities,
        "manifestPath": ai_status.get("manifestPath").cloned().unwrap_or_else(|| json!(AI_MANIFEST_PATH)),
        "errors": ai_status.get("errors").cloned().unwrap_or_else(|| json!([])),
        "recommendedAction": ai_status.get("recommendedAction").cloned().unwrap_or_else(|| json!("none")),
    })
}

fn error_message(error: &anyhow::Error) -> String {
    error.to_string()
}

fn lifecycle_failure(
    name: &str,
    project: Value,
    project_id: &str,
    stage: &str,
    error: String,
    output: Option<Value>,
    logs: Option<Value>,
) -> Value {
    let mut result = json!({
        "success": false,
        "ready": false,
        "recoverable": true,
        "stage": stage,
        "project": project,
        "projectId": project_id,
        "project_id": project_id,
        "error": error,
        "message": format!(
            "Project \"{name}\" files were created (ID: {project_id}), but the {stage} stage failed. The project is NOT running. Fix the project and retry with rebuild_project or start_project_server."
        )
    });
    if let Some(output) = output {
        result["output"] = output;
    }
    if let Some(logs) = logs {
        result["logs"] = logs;
    }
    result
}

#[async_trait]
impl Tool for ProjectCreateTool {
    fn name(&self) -> &str {
        "create_project"
    }
    fn description(&self) -> &str {
        "Create a new project shell or a full AI-generated project. For large projects, prefer development_mode=true so you can create the project first, then add or modify files incrementally with write_project_file / patch_project_file instead of sending every file in one tool call."
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Project name, for example: expense tracker" },
                "type": { "type": "string", "enum": ["frontend", "backend", "fullstack"], "description": "Project type" },
                "files": { "type": "object", "description": "Optional file content map {relativePath: fileContent}. In development_mode this may be omitted or partial so the AI can continue writing files incrementally afterward." },
                "meta": { "type": "object", "description": ".world-meta.json content, including runtime config, API definitions, and data schema" },
                "development_mode": { "type": "boolean", "description": "When true, create the project in incremental development mode. The AI can then call write_project_file / patch_project_file multiple times instead of generating all code in one response." },
                "install_dependencies": { "type": "boolean", "description": "When true, install dependencies immediately after project creation. Defaults to false in development_mode and true otherwise when package.json exists." },
                "build_and_start": { "type": "boolean", "description": "When true, build (if needed) and start the project immediately. Defaults to false in development_mode and true otherwise." },
                "cleanup_dependencies_on_success": { "type": "boolean", "description": "When true, remove node_modules after a successful build/start to save disk space. Leave false during iterative development." },
                "cleanup_build_cache_on_success": { "type": "boolean", "description": "When true, remove build caches such as .next/cache after a successful build/start to save disk space." },
                "ai_integration": { "type": "boolean", "description": "Generate the AI integration scaffold. Defaults to true; set false for presentation-only apps." },
                "ai_integration_note": { "type": "string", "description": "Reason or note recorded in AI_INTEGRATION.md, especially when ai_integration is false." },
                "template": { "type": "string", "enum": ["next-crud", "next-dashboard", "node-api", "blank"], "description": "Deterministic application template. When set (or when entities are provided), the project is generated from the application scaffold instead of the legacy example capability stub." },
                "entities": {
                    "type": "array",
                    "description": "Business entities to generate CRUD UI, API routes, data layer and AI capabilities for. Providing entities enables scaffold mode.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string", "description": "Singular entity name, for example expense" },
                            "table": { "type": "string", "description": "Table name; defaults to the pluralized entity name, for example expenses" },
                            "fields": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "name": { "type": "string" },
                                        "type": { "type": "string", "enum": ["text", "number", "integer", "boolean"] },
                                        "required": { "type": "boolean" },
                                        "primaryKey": { "type": "boolean" },
                                        "defaultSql": { "type": "string" }
                                    },
                                    "required": ["name", "type"]
                                }
                            }
                        },
                        "required": ["name"]
                    }
                },
                "features": { "type": "array", "items": { "type": "string" }, "description": "Scaffold features such as core, data, crud-ui, ai, search, upload, chart, settings. Only with template node-api, add hono to serve a static public/ frontend and JSON API with Hono. Omit hono for a dependency-free Node API." }
            },
            "required": ["name", "type"]
        })
    }
    fn domain(&self) -> &str {
        "desktop"
    }
    // Electron's permission engine default-allows project-scoped lifecycle
    // tools ("project-scoped tools are safe by design"); keep that UX.
    fn permission(&self) -> &str {
        "allow"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        // One new project per run, mirroring the TypeScript harness's
        // sessionState.createdProjectId guard (checked before anything else).
        if let Some(project_id) = services
            .created_project_id
            .lock()
            .expect("created project lock poisoned")
            .clone()
        {
            return Ok(json!({
                "success": false,
                "error": format!(
                    "本次对话已创建项目 {project_id}，不允许再创建新项目。请使用 write_project_file 工具修改已创建的项目文件，project_id 为 \"{project_id}\"。"
                )
            }));
        }
        if let Some(project_id) = services
            .target_project_id
            .as_deref()
            .map(str::trim)
            .filter(|project_id| !project_id.is_empty())
        {
            return Ok(json!({
                "success": false,
                "error": format!(
                "本次对话正在优化现有项目 {project_id}，不允许创建新项目。请使用 write_project_file 工具将代码写入已有项目，project_id 为 \"{project_id}\"。"
                )
            }));
        }
        let name = require_str(&input, "name")?.trim().to_string();
        anyhow::ensure!(!name.is_empty(), "create_project 的 name 不能为空。");
        let project_type = project_type(&input)?.to_string();
        let development_mode = input
            .get("development_mode")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        // Electron generates the ID before writing any files. Keep that ID
        // explicit when handing the project to Rust so TS/Rust switching can
        // address the same directory and metadata record.
        let project_id = generate_project_id(&name);
        let ai_integration = ai_integration_enabled(&input)?;
        let ai_note = ai_integration_note(&input);
        let use_scaffold = scaffold_requested(&input);
        let user_files = project_files(&input, development_mode)?;
        let user_meta = object_argument(&input, "meta", true)?;
        let (files, meta, scaffold_meta) = if use_scaffold {
            let input_plan = scaffold_input(
                &project_id,
                &name,
                &project_type,
                &input,
                entity_specs(&input)?,
                ai_integration,
                ai_note.clone(),
                development_mode,
            )?;
            let scaffold_plan = worldbase_scaffold::plan(&input_plan)?;
            let user_files_map: BTreeMap<String, String> = user_files
                .iter()
                .filter_map(|(path, content)| {
                    content
                        .as_str()
                        .map(|content| (path.clone(), content.to_string()))
                })
                .collect();
            let merged_files =
                worldbase_scaffold::plan::merge_files(scaffold_plan.files.clone(), &user_files_map);
            let files: Map<String, Value> = merged_files
                .into_iter()
                .map(|(path, content)| (path, Value::String(content)))
                .collect();
            let merged_meta = worldbase_scaffold::plan::merge_meta(
                &scaffold_plan.meta,
                &Value::Object(user_meta.clone()),
            );
            let meta = merged_meta.as_object().cloned().unwrap_or_default();
            (files, meta, Some(scaffold_plan.meta))
        } else {
            (user_files, user_meta, None)
        };
        let next_hint = meta
            .get("framework")
            .and_then(Value::as_str)
            .is_some_and(|framework| framework.eq_ignore_ascii_case("nextjs"))
            || files.contains_key("next.config.js")
            || files.contains_key("next.config.mjs")
            || files.contains_key("next.config.ts")
            || files.contains_key("next.config.cjs")
            || package_has_next(&files);
        let ai_files = if use_scaffold {
            Map::new()
        } else {
            ai_scaffold_files(
                &project_id,
                &name,
                &project_type,
                &files,
                &meta,
                ai_integration,
                ai_note.as_deref(),
            )?
        };

        // Match Electron's workflow metadata while preserving any additional
        // caller-provided workflow fields.
        let mut full_meta = meta;
        let mut workflow = full_meta
            .remove("workflow")
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        workflow.entry("mode").or_insert_with(|| {
            Value::String(
                if development_mode {
                    "development"
                } else {
                    "direct"
                }
                .into(),
            )
        });
        workflow
            .entry("incremental")
            .or_insert(Value::Bool(development_mode));
        full_meta.insert("workflow".into(), Value::Object(workflow));
        full_meta
            .entry("name")
            .or_insert_with(|| Value::String(name.clone()));
        full_meta
            .entry("type")
            .or_insert_with(|| Value::String(project_type.clone()));
        let meta_value = Value::Object(full_meta);

        let info = services
            .projects
            .create_project_with_id_and_files_and_template(
                &project_id,
                &name,
                &project_type,
                &files,
                meta_value,
                files.is_empty() && next_hint,
            )
            .await?;
        let project_id = info.id.clone();
        *services
            .created_project_id
            .lock()
            .expect("created project lock poisoned") = Some(project_id.clone());
        let project = metadata_project_value(services, &project_id);
        let root = services.projects.project_root(&project_id)?;
        write_scaffold_files(&root, &ai_files)?;
        let ai_status = ai_application_status(&root);
        let application = scaffold_meta
            .as_ref()
            .map(|plan_meta| application_info(&project_id, plan_meta, &ai_status));

        // Electron initializes declared SQLite tables before any lifecycle
        // work.  The Rust control plane owns that same schema operation.
        let _ = services
            .projects
            .initialize_project_database_for_tool(&project_id)?;

        let has_package_json = root.join("package.json").is_file();
        let should_install = input
            .get("install_dependencies")
            .and_then(Value::as_bool)
            .unwrap_or(!development_mode && has_package_json);
        let should_build_and_start = input
            .get("build_and_start")
            .and_then(Value::as_bool)
            .unwrap_or(!development_mode);
        let cleanup_dependencies = input
            .get("cleanup_dependencies_on_success")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let cleanup_build_cache = input
            .get("cleanup_build_cache_on_success")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if has_package_json && should_install {
            if let Err(error) = services.projects.install(&root).await {
                let _ = services
                    .projects
                    .cleanup_project_for_ui(&project_id, true, true)
                    .await;
                return Ok(lifecycle_failure(
                    &name,
                    project,
                    &project_id,
                    "install",
                    error_message(&error),
                    None,
                    None,
                ));
            }
        }

        if development_mode && !should_build_and_start {
            let mut result = json!({
                "success": true,
                "ready": false,
                "development_mode": true,
                "project": project,
                "projectId": project_id,
                "project_id": project_id,
                "message": format!("Project \"{name}\" created with ID: {project_id}. Development mode is active. Continue with write_project_file or patch_project_file, then call rebuild_project when ready.")
            });
            if let Some(application) = application.clone() {
                result["application"] = application;
            }
            return Ok(result);
        }

        let current_meta = metadata_project_value(services, &project_id);
        let is_next = current_meta
            .get("framework")
            .and_then(Value::as_str)
            .is_some_and(|framework| framework.eq_ignore_ascii_case("nextjs"))
            || next_hint;

        if should_build_and_start && is_next && has_package_json {
            let build = match services.projects.build_project_for_ui(&project_id).await {
                Ok(build) => build,
                Err(error) => {
                    return Ok(lifecycle_failure(
                        &name,
                        metadata_project_value(services, &project_id),
                        &project_id,
                        "build",
                        error_message(&error),
                        None,
                        None,
                    ));
                }
            };
            let build_ok = build
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !build_ok {
                let output = build.get("output").cloned();
                let error = build
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown build error")
                    .to_string();
                return Ok(lifecycle_failure(
                    &name,
                    metadata_project_value(services, &project_id),
                    &project_id,
                    "build",
                    error,
                    output,
                    None,
                ));
            }
            if cleanup_dependencies || cleanup_build_cache {
                let _ = services
                    .projects
                    .cleanup_project_for_ui(&project_id, cleanup_dependencies, cleanup_build_cache)
                    .await;
            }
        }

        let server = if should_build_and_start {
            match services.projects.start_dev(&project_id).await {
                Ok(server) => Some(server),
                Err(error) => {
                    let logs = services.projects.logs(&project_id, 40).await;
                    return Ok(lifecycle_failure(
                        &name,
                        metadata_project_value(services, &project_id),
                        &project_id,
                        "start",
                        error_message(&error),
                        None,
                        Some(serde_json::to_value(logs)?),
                    ));
                }
            }
        } else {
            None
        };

        let project = metadata_project_value(services, &project_id);
        let (status, port, ready) = server
            .as_ref()
            .map(|server| {
                (
                    server.status.clone(),
                    Some(server.port),
                    server.status == "running",
                )
            })
            .unwrap_or_else(|| ("created".to_string(), None, false));
        let command = project
            .get("runtime")
            .and_then(|runtime| runtime.get("backend"))
            .and_then(|backend| backend.get("command"))
            .and_then(Value::as_str)
            .unwrap_or("node server.js");
        let mut result = json!({
            "success": true,
            "ready": ready,
            "project": project,
            "projectId": project_id,
            "project_id": project_id,
            "port": port,
            "status": status,
            "development_mode": development_mode,
            "message": format!("Project \"{name}\" created with ID: {project_id}.{} Runtime configured with command: {command}{}", if should_install { " Dependencies installed." } else { " Dependencies were not auto-installed." }, if let Some(port) = port { format!(" Running on port {port}") } else if should_build_and_start { String::new() } else { " Continue editing files and call rebuild_project when ready.".to_string() })
        });
        if let Some(application) = application {
            result["application"] = application;
        }
        Ok(result)
    }
}

fn entity_name_from_table(table: &str) -> String {
    table
        .strip_suffix('s')
        .filter(|name| !name.is_empty())
        .unwrap_or(table)
        .to_string()
}

fn field_type_from_sqlite(value: Option<&str>) -> String {
    match value.unwrap_or("TEXT").trim().to_ascii_uppercase().as_str() {
        "INTEGER" | "INT" => "integer",
        "BOOLEAN" | "BOOL" => "boolean",
        "REAL" | "FLOAT" | "DOUBLE" | "NUMERIC" => "number",
        _ => "text",
    }
    .to_string()
}

fn entities_from_project_meta(meta: &Value) -> Vec<worldbase_scaffold::EntitySpec> {
    let mut entities = Vec::new();
    let Some(tables) = meta.pointer("/dataSchema/tables").and_then(Value::as_array) else {
        return entities;
    };
    for table in tables {
        let Some(table_name) = table.get("name").and_then(Value::as_str) else {
            continue;
        };
        let table_name = table_name.trim();
        if table_name.is_empty() {
            continue;
        }
        let name = entity_name_from_table(table_name);
        let fields = table
            .get("columns")
            .and_then(Value::as_array)
            .map(|columns| {
                columns
                    .iter()
                    .filter_map(|column| {
                        let field_name = column.get("name").and_then(Value::as_str)?;
                        if field_name.trim().is_empty() {
                            return None;
                        }
                        Some(worldbase_scaffold::FieldSpec {
                            name: field_name.to_string(),
                            field_type: field_type_from_sqlite(
                                column.get("type").and_then(Value::as_str),
                            ),
                            required: column
                                .get("notNull")
                                .or_else(|| column.get("required"))
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                            primary_key: column
                                .get("primaryKey")
                                .or_else(|| column.get("primary_key"))
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                            default_sql: column
                                .get("defaultSql")
                                .or_else(|| column.get("default_sql"))
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        entities.push(worldbase_scaffold::EntitySpec {
            name,
            table: table_name.to_string(),
            fields,
        });
    }
    entities
}

fn ensure_relative_project_path(path: &str) -> Result<()> {
    let normalized = path.replace('\\', "/");
    anyhow::ensure!(
        !path.trim().is_empty()
            && !normalized.starts_with('/')
            && !normalized.contains('\0')
            && !normalized.split('/').any(|part| part == ".."),
        "generated file path escapes the project directory: {path}",
    );
    Ok(())
}

fn upgrade_scaffold_input(
    project_id: &str,
    meta: &Value,
    input: &Value,
) -> Result<worldbase_scaffold::ScaffoldInput> {
    let entities = entities_from_project_meta(meta);
    let template = input
        .get("template")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|template| !template.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            meta.pointer("/template/id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .or_else(|| {
            let is_node = meta.get("framework").and_then(Value::as_str) == Some("node")
                || meta.pointer("/runtime/type").and_then(Value::as_str) == Some("api");
            is_node.then(|| "node-api".to_string())
        })
        .unwrap_or_else(|| worldbase_scaffold::DEFAULT_TEMPLATE.to_string());
    let features = match string_array_argument(input, "features")? {
        Some(features) => features,
        None => meta
            .get("features")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .filter(|features| !features.is_empty())
            .unwrap_or_else(|| {
                default_scaffold_features(
                    &entities,
                    meta.pointer("/aiIntegration/enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                )
            }),
    };
    let mut features = features;
    features.retain(|feature| worldbase_scaffold::SUPPORTED_FEATURES.contains(&feature.as_str()));
    if features.is_empty() {
        features = default_scaffold_features(
            &entities,
            meta.pointer("/aiIntegration/enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        );
    }
    let name = meta
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(project_id)
        .to_string();
    let project_type = meta
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("fullstack")
        .to_string();
    Ok(worldbase_scaffold::ScaffoldInput {
        project_id: project_id.to_string(),
        name,
        project_type,
        template,
        entities,
        features,
        ai_integration: meta
            .pointer("/aiIntegration/enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        ai_integration_note: None,
        development_mode: meta
            .pointer("/workflow/mode")
            .and_then(Value::as_str)
            .is_some_and(|mode| mode == "development"),
    })
}

fn safe_sql_identifier(value: &str) -> Result<&str> {
    let value = value.trim();
    anyhow::ensure!(
        !value.is_empty()
            && value
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '_'),
        "unsafe SQL identifier: {value}"
    );
    Ok(value)
}

fn merge_data_schema(existing: &Value, planned: &Value) -> Value {
    let mut merged = existing.as_object().cloned().unwrap_or_default();
    let mut tables = merged
        .get("tables")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for planned_table in planned
        .get("tables")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(table_name) = planned_table.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(existing_table) = tables
            .iter_mut()
            .find(|table| table.get("name").and_then(Value::as_str) == Some(table_name))
        else {
            tables.push(planned_table.clone());
            continue;
        };
        let mut columns = existing_table
            .get("columns")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for planned_column in planned_table
            .get("columns")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(column_name) = planned_column.get("name").and_then(Value::as_str) else {
                continue;
            };
            if !columns
                .iter()
                .any(|column| column.get("name").and_then(Value::as_str) == Some(column_name))
            {
                columns.push(planned_column.clone());
            }
        }
        existing_table["columns"] = Value::Array(columns);
    }
    merged.insert("tables".into(), Value::Array(tables));
    for key in ["database", "dbPath", "schemaVersion"] {
        if merged.get(key).is_none() {
            if let Some(value) = planned.get(key) {
                merged.insert(key.to_string(), value.clone());
            }
        }
    }
    Value::Object(merged)
}

fn apply_additive_sqlite_columns(root: &Path, schema: &Value) -> Result<Vec<String>> {
    if schema
        .get("database")
        .and_then(Value::as_str)
        .is_none_or(|database| database != "sqlite")
    {
        return Ok(Vec::new());
    }
    let Some(db_relative) = schema.get("dbPath").and_then(Value::as_str) else {
        return Ok(Vec::new());
    };
    anyhow::ensure!(
        !db_relative.trim().is_empty()
            && !db_relative.starts_with('/')
            && !db_relative.contains('\0')
            && !db_relative.split('/').any(|part| part == ".."),
        "unsafe project database path: {db_relative}"
    );
    let db_path = root.join(db_relative);
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let connection = rusqlite::Connection::open(&db_path)?;
    let mut added = Vec::new();
    for table in schema
        .get("tables")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(table_name) = table.get("name").and_then(Value::as_str) else {
            continue;
        };
        let table_name = safe_sql_identifier(table_name)?;
        let mut statement = connection.prepare(&format!("PRAGMA table_info(\"{table_name}\")"))?;
        let existing = statement
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<std::result::Result<std::collections::HashSet<_>, _>>()?;
        for column in table
            .get("columns")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(column_name) = column.get("name").and_then(Value::as_str) else {
                continue;
            };
            let column_name = safe_sql_identifier(column_name)?;
            if existing.contains(column_name) {
                continue;
            }
            let column_type = column
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("TEXT")
                .trim()
                .to_ascii_uppercase();
            let column_type = match column_type.as_str() {
                "INTEGER" | "INT" => "INTEGER",
                "REAL" | "FLOAT" | "DOUBLE" | "NUMERIC" => "REAL",
                "BLOB" => "BLOB",
                _ => "TEXT",
            };
            connection.execute_batch(&format!(
                "ALTER TABLE \"{table_name}\" ADD COLUMN \"{column_name}\" {column_type}"
            ))?;
            added.push(format!("{table_name}.{column_name}"));
        }
    }
    Ok(added)
}

/// Bring an existing managed project up to the current scaffold plan without
/// overwriting any file the project already owns. Metadata and SQLite columns
/// are extended additively so upgraded apps get the same soft-delete contract.
pub struct ProjectUpgradeTool;

#[async_trait]
impl Tool for ProjectUpgradeTool {
    fn name(&self) -> &str {
        "upgrade_project"
    }

    fn description(&self) -> &str {
        "Make an existing managed project AI-usable by repairing legacy AI capability manifests and adding missing application-scaffold files. Existing project files are never overwritten; the result reports manifest validation errors and authoritative AI readiness."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "project_id": { "type": "string", "description": "Existing project ID to make AI-capable or upgrade" },
                "dry_run": { "type": "boolean", "description": "When true, report the files that would be created without writing anything. Defaults to false." },
                "ai_only": { "type": "boolean", "description": "Only repair, validate, and enable AI capability integration. Do not generate or modify business/CRUD scaffold files. Use this when the user asks to make an existing app usable by AI." },
                "template": { "type": "string", "enum": ["next-crud", "next-dashboard", "node-api", "blank"], "description": "Override the template. Defaults to the project's recorded template or next-crud." },
                "features": { "type": "array", "items": { "type": "string" }, "description": "Override the feature list for the generated app." }
            },
            "required": ["project_id"]
        })
    }

    fn domain(&self) -> &str {
        "desktop"
    }

    fn permission(&self) -> &str {
        "allow"
    }

    fn electron_native(&self) -> bool {
        true
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let project_id = require_str(&input, "project_id")?.trim().to_string();
        anyhow::ensure!(
            !project_id.is_empty(),
            "upgrade_project 的 project_id 不能为空。"
        );
        crate::compat_tools::ensure_project_allowed(services, &project_id)?;
        let dry_run = input
            .get("dry_run")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let ai_only = input
            .get("ai_only")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let root = services.projects.project_root(&project_id)?;
        let meta = services.projects.project_meta(&project_id)?;
        let plan_input = upgrade_scaffold_input(&project_id, &meta, &input)?;
        let scaffold_plan = worldbase_scaffold::plan(&plan_input)?;
        let manifest_repairs = repair_legacy_capability_risks(&root, dry_run)?;

        if ai_only {
            let ai_status = ai_application_status(&root);
            let application = application_info(&project_id, &scaffold_plan.meta, &ai_status);
            let ai_ready = ai_status.get("status").and_then(Value::as_str) == Some("ready");
            return Ok(json!({
                "success": dry_run || !plan_input.ai_integration || ai_ready,
                "ready": ai_ready,
                "projectId": project_id,
                "dryRun": dry_run,
                "mode": "ai_only",
                "created": [],
                "skipped": [],
                "manifestRepairs": manifest_repairs,
                "warnings": scaffold_plan.warnings,
                "application": application,
                "aiApplication": ai_status,
            }));
        }

        let mut warnings = scaffold_plan.warnings.clone();
        if plan_input.entities.is_empty() {
            warnings.push(
                "project metadata has no dataSchema.tables; the upgraded app has no business entities"
                    .to_string(),
            );
        }

        let mut created = Vec::new();
        let mut skipped = Vec::new();
        for (relative_path, content) in &scaffold_plan.files {
            ensure_relative_project_path(relative_path)?;
            let target = root.join(relative_path);
            if target.exists() {
                skipped.push(Value::String(relative_path.clone()));
                continue;
            }
            created.push(Value::String(relative_path.clone()));
            if dry_run {
                continue;
            }
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&target, content)
                .map_err(|error| anyhow::anyhow!("write {}: {error}", target.display()))?;
        }

        if !dry_run {
            let mut updated_meta = meta.clone();
            if let Some(planned_meta) = scaffold_plan.meta.as_object() {
                if let Some(target) = updated_meta.as_object_mut() {
                    for key in ["template", "features", "aiIntegration"] {
                        if !target.contains_key(key) {
                            if let Some(value) = planned_meta.get(key) {
                                target.insert(key.to_string(), value.clone());
                            }
                        }
                    }
                }
            }
            if let Some(planned_schema) = scaffold_plan.meta.get("dataSchema") {
                let existing_schema = updated_meta
                    .get("dataSchema")
                    .cloned()
                    .unwrap_or(Value::Null);
                let merged_schema = merge_data_schema(&existing_schema, planned_schema);
                if let Some(target) = updated_meta.as_object_mut() {
                    target.insert("dataSchema".into(), merged_schema.clone());
                }
                std::fs::write(
                    root.join(".world-meta.json"),
                    format!("{}\n", serde_json::to_string_pretty(&updated_meta)?),
                )
                .map_err(|error| anyhow::anyhow!("write .world-meta.json: {error}"))?;
                match apply_additive_sqlite_columns(&root, &merged_schema) {
                    Ok(added) => {
                        for column in added {
                            warnings.push(format!(
                                "added missing database column for upgraded app: {column}"
                            ));
                        }
                    }
                    Err(error) => warnings.push(format!(
                        "additive database migration failed; review the project data schema: {error}"
                    )),
                }
                let _ = services
                    .projects
                    .initialize_project_database_for_tool(&project_id);
            }
        }

        let ai_status = ai_application_status(&root);
        let application = application_info(&project_id, &scaffold_plan.meta, &ai_status);
        let ai_ready = ai_status.get("status").and_then(Value::as_str) == Some("ready");
        if plan_input.ai_integration && !dry_run && !ai_ready {
            let errors = ai_status
                .get("errors")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for error in errors {
                if let Some(error) = error.as_str() {
                    warnings.push(format!("AI application manifest is invalid: {error}"));
                }
            }
        }

        Ok(json!({
            "success": dry_run || !plan_input.ai_integration || ai_ready,
            "ready": ai_ready,
            "projectId": project_id,
            "dryRun": dry_run,
            "mode": "full",
            "created": created,
            "skipped": skipped,
            "manifestRepairs": manifest_repairs,
            "warnings": warnings,
            "application": application,
            "aiApplication": ai_status,
        }))
    }
}

/// Electron's `start_project_server` contract over `start_dev`: returns the
/// runtime snapshot plus recent startup logs in the frozen Node shape.
pub struct ProjectStartServerTool;

async fn project_server_result(
    services: &ToolServices,
    project_id: &str,
    status_label: &str,
    info: &worldbase_protocol::types::DevServerInfo,
) -> Result<Value> {
    let runtime = services.projects.status(project_id).await.ok();
    let port = runtime
        .as_ref()
        .and_then(|status| status.get("port"))
        .and_then(Value::as_u64)
        .map(|port| port as u16)
        .unwrap_or(info.port);
    let started_at = runtime
        .as_ref()
        .and_then(|status| status.get("startedAt").cloned());
    let startup_logs: Vec<Value> = services
        .projects
        .logs(project_id, 20)
        .await
        .into_iter()
        .map(|entry| json!({ "type": entry.kind, "text": entry.text, "time": entry.time }))
        .collect();
    Ok(json!({
        "project_id": project_id,
        "status": status_label,
        "port": port,
        "pid": info.pid,
        "started_at": started_at,
        "startup_logs": startup_logs,
    }))
}

#[async_trait]
impl Tool for ProjectStartServerTool {
    fn name(&self) -> &str {
        "start_project_server"
    }
    fn description(&self) -> &str {
        "Start a project server in the background and return its runtime info plus recent startup logs."
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "project_id": { "type": "string", "description": "Project ID" }
            },
            "required": ["project_id"]
        })
    }
    fn domain(&self) -> &str {
        "desktop"
    }
    fn permission(&self) -> &str {
        "allow"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let project_id = require_str(&input, "project_id")?;
        crate::compat_tools::ensure_project_allowed(services, project_id)?;
        // `start_dev` returns the existing handle when one is active; label
        // that case the way Electron's StartResult did.
        let already_running = services
            .projects
            .status(project_id)
            .await
            .ok()
            .and_then(|status| {
                status
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .is_some_and(|status| status == "running");
        let info = services.projects.start_dev(project_id).await?;
        let label = if already_running {
            "already_running"
        } else {
            info.status.as_str()
        };
        project_server_result(services, project_id, label, &info).await
    }
}

/// Electron's `restart_project_server`: force-stop, then a fresh start.
pub struct ProjectRestartServerTool;

#[async_trait]
impl Tool for ProjectRestartServerTool {
    fn name(&self) -> &str {
        "restart_project_server"
    }
    fn description(&self) -> &str {
        "Force-stop any existing project server process, then start a fresh one and return new runtime info plus startup logs."
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "project_id": { "type": "string", "description": "Project ID" }
            },
            "required": ["project_id"]
        })
    }
    fn domain(&self) -> &str {
        "desktop"
    }
    fn permission(&self) -> &str {
        "allow"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let project_id = require_str(&input, "project_id")?;
        crate::compat_tools::ensure_project_allowed(services, project_id)?;
        let _ = services.projects.stop_dev(project_id).await?;
        let info = services.projects.start_dev(project_id).await?;
        project_server_result(services, project_id, info.status.as_str(), &info).await
    }
}

pub struct ProjectListTool;

#[async_trait]
impl Tool for ProjectListTool {
    fn name(&self) -> &str {
        "project_list"
    }
    fn description(&self) -> &str {
        "List all created projects and their runtime status."
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {} })
    }
    fn domain(&self) -> &str {
        "desktop"
    }
    fn electron_native(&self) -> bool {
        true
    }
    async fn execute(&self, _input: Value, services: &ToolServices) -> Result<Value> {
        let list = services
            .projects
            .list_projects()?
            .into_iter()
            .filter(|project| crate::compat_tools::project_is_allowed(services, &project.id))
            .collect::<Vec<_>>();
        // Electron's list_projects attaches the live runtime status to every
        // entry; keep that shape for the alias the model sees.
        let mut projects = Vec::with_capacity(list.len());
        for project in list {
            let id = project.id.clone();
            let runtime = services.projects.status(&id).await.unwrap_or_else(
                |error| json!({ "projectId": id, "status": "error", "error": error.to_string() }),
            );
            let mut entry = serde_json::to_value(project)?;
            if let Some(object) = entry.as_object_mut() {
                object.insert("runtime".into(), runtime);
            }
            projects.push(entry);
        }
        Ok(json!({ "projects": projects }))
    }
}

pub struct ProjectDevStartTool;

/// `start_project_server` is the Electron-facing alias for this tool.  The
/// Electron contract has no `install` argument and the runtime manager owns
/// first-run dependency installation, so an omitted flag must mean "start"
/// rather than the legacy Rust-only "install then return" behavior.
fn install_requested(input: &Value) -> bool {
    input
        .get("install")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

#[async_trait]
impl Tool for ProjectDevStartTool {
    fn name(&self) -> &str {
        "project_dev_start"
    }
    fn description(&self) -> &str {
        "启动项目 dev server（pnpm install 后可用）"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "project": { "type": "string" },
                "install": { "type": "boolean", "description": "先执行 pnpm install" }
            },
            "required": ["project"]
        })
    }
    fn domain(&self) -> &str {
        "desktop"
    }
    fn permission(&self) -> &str {
        "ask"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        // `project_id` is the Electron spelling; retain `project` for the
        // original Rust protocol and CLI callers.
        let project = input
            .get("project_id")
            .or_else(|| input.get("project"))
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("missing required string parameter: project_id"))?;
        crate::compat_tools::ensure_project_allowed(services, project)?;
        if install_requested(&input) {
            let path = services.projects.list_projects()?;
            let found = path.iter().find(|p| p.id == project);
            if let Some(p) = found {
                let log = services
                    .projects
                    .install(std::path::Path::new(&p.path))
                    .await?;
                return Ok(
                    json!({ "installLog": log, "note": "install 完成，请再次调用且 install=false 启动" }),
                );
            }
        }
        let info = services.projects.start_dev(project).await?;
        Ok(serde_json::to_value(&info)?)
    }
}

pub struct ProjectDevStopTool;

#[async_trait]
impl Tool for ProjectDevStopTool {
    fn name(&self) -> &str {
        "project_dev_stop"
    }
    fn description(&self) -> &str {
        "停止项目 dev server"
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "project": { "type": "string" } },
            "required": ["project"]
        })
    }
    fn domain(&self) -> &str {
        "desktop"
    }
    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let project = input
            .get("project_id")
            .or_else(|| input.get("project"))
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow::anyhow!("missing required string parameter: project_id"))?;
        crate::compat_tools::ensure_project_allowed(services, project)?;
        let stopped = services.projects.stop_dev(project).await?;
        Ok(json!({ "stopped": stopped }))
    }
}

/// Restart a managed project server, mirroring Electron's
/// `restart_project_server` tool.  Stopping first is important because
/// `start_dev` intentionally returns an existing handle when one is active.
pub struct ProjectDevRestartTool;

#[async_trait]
impl Tool for ProjectDevRestartTool {
    fn name(&self) -> &str {
        "project_dev_restart"
    }

    fn description(&self) -> &str {
        "重启项目 dev server"
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "project_id": { "type": "string", "description": "Project ID" } },
            "required": ["project_id"]
        })
    }

    fn domain(&self) -> &str {
        "desktop"
    }
    fn electron_native(&self) -> bool {
        true
    }

    fn permission(&self) -> &str {
        "ask"
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let project = require_str(&input, "project_id")?;
        crate::compat_tools::ensure_project_allowed(services, project)?;
        let _ = services.projects.stop_dev(project).await?;
        let info = services.projects.start_dev(project).await?;
        Ok(serde_json::to_value(&info)?)
    }
}

/// Return the lifecycle/health state of a managed project server.
pub struct ProjectStatusTool;

fn read_project_status_metadata(
    root: Option<&Path>,
) -> (
    Option<String>,
    Option<String>,
    Option<String>,
    bool,
    bool,
    bool,
    bool,
) {
    let Some(root) = root else {
        return (None, None, None, false, false, false, false);
    };

    let package_json_path = root.join("package.json");
    let package_json_exists = package_json_path.is_file();
    let node_modules_present = root.join("node_modules").is_dir();
    let standalone_build_present = root.join(".next/standalone/server.js").is_file();
    let metadata = root
        .join(".world-meta.json")
        .is_file()
        .then(|| std::fs::read_to_string(root.join(".world-meta.json")).ok())
        .flatten()
        .and_then(|contents| serde_json::from_str::<Value>(&contents).ok());
    let framework = metadata
        .as_ref()
        .and_then(|value| value.get("framework"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let build_status = metadata
        .as_ref()
        .and_then(|value| value.get("buildStatus"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let last_build_at = metadata
        .as_ref()
        .and_then(|value| value.get("lastBuildAt"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let is_next_project = framework
        .as_deref()
        .is_some_and(|value| value.eq_ignore_ascii_case("nextjs"))
        || std::fs::read_to_string(&package_json_path)
            .ok()
            .and_then(|contents| serde_json::from_str::<Value>(&contents).ok())
            .is_some_and(|package| {
                ["dependencies", "devDependencies"].into_iter().any(|key| {
                    package
                        .get(key)
                        .and_then(Value::as_object)
                        .is_some_and(|dependencies| dependencies.contains_key("next"))
                })
            });

    (
        framework,
        build_status,
        last_build_at,
        package_json_exists,
        node_modules_present,
        standalone_build_present,
        is_next_project,
    )
}

fn failure_value(
    source: &str,
    phase: &str,
    status: &str,
    summary: String,
    time: Option<Value>,
    exit_code: Option<Value>,
    error: Option<String>,
    stderr_excerpt: Vec<String>,
) -> Value {
    let mut failure = serde_json::Map::new();
    failure.insert("source".into(), json!(source));
    failure.insert("phase".into(), json!(phase));
    failure.insert("status".into(), json!(status));
    failure.insert("summary".into(), json!(summary));
    if let Some(time) = time {
        failure.insert("time".into(), time);
    }
    if let Some(exit_code) = exit_code {
        failure.insert("exitCode".into(), exit_code);
    }
    if let Some(error) = error {
        failure.insert("error".into(), json!(error));
    }
    failure.insert("stderrExcerpt".into(), json!(stderr_excerpt));
    Value::Object(failure)
}

fn latest_project_failure(
    status: &Value,
    build_status: Option<&str>,
    last_build_at: Option<&str>,
    recent_error_texts: &[String],
) -> Option<Value> {
    let runtime_status = status
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("not_started");
    let runtime_failure = match runtime_status {
        "crashed" => Some(failure_value(
            "runtime",
            "crash",
            runtime_status,
            status
                .get("error")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("Project process crashed")
                .to_string(),
            status.get("startedAt").cloned(),
            status
                .get("exitCode")
                .or_else(|| status.get("exit_code"))
                .cloned(),
            status
                .get("error")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            recent_error_texts.to_vec(),
        )),
        "error" => Some(failure_value(
            "runtime",
            "spawn",
            runtime_status,
            status
                .get("error")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("Project runtime failed to start")
                .to_string(),
            status.get("startedAt").cloned(),
            status
                .get("exitCode")
                .or_else(|| status.get("exit_code"))
                .cloned(),
            status
                .get("error")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            recent_error_texts.to_vec(),
        )),
        _ => None,
    };
    let build_failure = if build_status == Some("failed") {
        Some(failure_value(
            "build",
            "build_failed",
            "failed",
            "Build failed".into(),
            last_build_at.map(|value| json!(value)),
            None,
            None,
            recent_error_texts.to_vec(),
        ))
    } else {
        None
    };

    match (runtime_failure, build_failure) {
        (Some(runtime), Some(build)) => {
            let runtime_time = runtime.get("time").and_then(Value::as_str);
            let build_time = build.get("time").and_then(Value::as_str);
            if runtime_time.is_some() && build_time.is_none() {
                Some(runtime)
            } else if runtime_time.is_none() && build_time.is_some() {
                Some(build)
            } else if runtime_time.unwrap_or_default() >= build_time.unwrap_or_default() {
                Some(runtime)
            } else {
                Some(build)
            }
        }
        (Some(runtime), None) => Some(runtime),
        (None, Some(build)) => Some(build),
        (None, None) => None,
    }
}

fn recommended_next_debug_step(
    runtime_status: &str,
    last_failure: Option<&Value>,
    has_recent_error_logs: bool,
) -> &'static str {
    if last_failure
        .and_then(|failure| failure.get("source"))
        .and_then(Value::as_str)
        == Some("build")
    {
        return "check_build_output";
    }
    if last_failure
        .and_then(|failure| failure.get("phase"))
        .and_then(Value::as_str)
        .is_some_and(|phase| matches!(phase, "terminated_before_ready" | "ready_timeout" | "spawn"))
    {
        return "inspect_startup_failure";
    }
    if matches!(runtime_status, "crashed" | "error") {
        let has_failure_excerpt = last_failure
            .and_then(|failure| failure.get("stderrExcerpt"))
            .and_then(Value::as_array)
            .is_some_and(|excerpt| !excerpt.is_empty());
        return if has_recent_error_logs || has_failure_excerpt {
            "check_stderr_logs"
        } else {
            "restart_project_server"
        };
    }
    "none"
}

#[async_trait]
impl Tool for ProjectStatusTool {
    fn name(&self) -> &str {
        "get_project_status"
    }

    fn description(&self) -> &str {
        "Get the current project runtime status, port, PID, dependency/build state, AI application manifest readiness/errors, and the most recent structured runtime failure summary."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "project_id": { "type": "string", "description": "Project ID" } },
            "required": ["project_id"]
        })
    }

    fn domain(&self) -> &str {
        "desktop"
    }
    fn electron_native(&self) -> bool {
        true
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let project = require_str(&input, "project_id")?;
        crate::compat_tools::ensure_project_allowed(services, project)?;
        let status = services.projects.status(project).await?;
        let root = services.projects.project_root(project).ok();
        let (
            framework,
            build_status,
            last_build_at,
            package_json_exists,
            node_modules_present,
            standalone_build_present,
            is_next_project,
        ) = read_project_status_metadata(root.as_deref());
        let needs_rebuild = if is_next_project {
            Some(
                services
                    .projects
                    .project_needs_rebuild_for_ui(project)
                    .unwrap_or(true),
            )
        } else {
            None
        };
        let dependency_status = if !package_json_exists {
            "not_applicable"
        } else if node_modules_present {
            "installed"
        } else {
            "missing"
        };
        let recent_logs = services.projects.logs(project, 20).await;
        let stderr_logs = recent_logs
            .iter()
            .filter(|entry| entry.kind == "stderr")
            .cloned()
            .collect::<Vec<_>>();
        let recent_error_logs = stderr_logs
            .split_at(stderr_logs.len().saturating_sub(10))
            .1
            .to_vec();
        let recent_error_texts = recent_error_logs
            .iter()
            .flat_map(|entry| entry.text.split(['\r', '\n']))
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect::<Vec<_>>();
        let recent_error_texts = recent_error_texts
            .split_at(recent_error_texts.len().saturating_sub(12))
            .1
            .to_vec();
        let last_failure = latest_project_failure(
            &status,
            build_status.as_deref(),
            last_build_at.as_deref(),
            &recent_error_texts,
        );
        let runtime_status = status
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("not_started");
        let recommended_prepare_action = if !package_json_exists {
            "none"
        } else if !is_next_project {
            if node_modules_present {
                "none"
            } else {
                "install_dependencies"
            }
        } else if needs_rebuild == Some(true) {
            "rebuild_project"
        } else if standalone_build_present {
            "none"
        } else if node_modules_present {
            "rebuild_project"
        } else {
            "install_dependencies"
        };
        let recommended_debug_step = recommended_next_debug_step(
            runtime_status,
            last_failure.as_ref(),
            !recent_error_logs.is_empty(),
        );

        let mut result = status.as_object().cloned().unwrap_or_default();
        let ai_application = root
            .as_deref()
            .map(ai_application_status)
            .unwrap_or_else(|| json!({"status": "unknown", "errors": []}));
        result.insert("aiApplication".into(), ai_application.clone());
        result.insert(
            "recommended_ai_action".into(),
            ai_application
                .get("recommendedAction")
                .cloned()
                .unwrap_or_else(|| json!("none")),
        );
        if let Some(framework) = framework {
            result.insert("framework".into(), json!(framework));
        }
        if let Some(build_status) = build_status {
            result.insert("build_status".into(), json!(build_status));
        }
        result.insert("package_json_exists".into(), json!(package_json_exists));
        result.insert("node_modules_present".into(), json!(node_modules_present));
        result.insert(
            "standalone_build_present".into(),
            json!(standalone_build_present),
        );
        if let Some(needs_rebuild) = needs_rebuild {
            result.insert("needs_rebuild".into(), json!(needs_rebuild));
        }
        result.insert("dependency_status".into(), json!(dependency_status));
        result.insert(
            "recommended_prepare_action".into(),
            json!(recommended_prepare_action),
        );
        if let Some(last_failure) = last_failure {
            let last_error_source = last_failure.get("source").cloned();
            let last_error_phase = last_failure.get("phase").cloned();
            let last_error_time = last_failure.get("time").cloned();
            let last_error_summary = last_failure.get("summary").cloned().or_else(|| {
                status
                    .get("error")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .map(|value| json!(value))
            });
            let last_error_excerpt = last_failure
                .get("stderrExcerpt")
                .cloned()
                .unwrap_or_else(|| json!(recent_error_texts));
            result.insert("last_failure".into(), last_failure);
            if let Some(value) = last_error_source {
                result.insert("last_error_source".into(), value);
            }
            if let Some(value) = last_error_phase {
                result.insert("last_error_phase".into(), value);
            }
            if let Some(value) = last_error_time {
                result.insert("last_error_time".into(), value);
            }
            if let Some(value) = last_error_summary {
                result.insert("last_error_summary".into(), value);
            }
            result.insert("last_error_excerpt".into(), last_error_excerpt);
        } else if let Some(error) = status
            .get("error")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
        {
            result.insert("last_error_summary".into(), json!(error));
            result.insert("last_error_excerpt".into(), json!(recent_error_texts));
        }
        result.insert(
            "recommended_next_debug_step".into(),
            json!(recommended_debug_step),
        );
        result.insert(
            "recent_error_logs".into(),
            serde_json::to_value(recent_error_logs)?,
        );
        Ok(Value::Object(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn services(root: &std::path::Path, target_project_id: Option<&str>) -> ToolServices {
        let workspace = root.join("workspace");
        let projects = root.join("projects");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&projects).unwrap();
        let store = Arc::new(worldbase_memory::Store::open(&root.join("store.sqlite")).unwrap());
        ToolServices {
            host: Arc::new(super::super::HostBridge::new()),
            current_stream: Arc::new(Mutex::new(String::new())),
            abort: None,
            workspace,
            folder_workspace: None,
            target_project_id: target_project_id.map(ToOwned::to_owned),
            created_project_id: Arc::new(Mutex::new(None)),
            allowed_mcp_server_ids: None,
            plan_goal: Arc::new(Mutex::new(None)),
            todo_items: Arc::new(Mutex::new(Vec::new())),
            read_files: Arc::new(Mutex::new(std::collections::HashSet::new())),
            visible_tool_catalog: None,
            catalog_runtime: None,
            conversation_id: None,
            cross_conversation_recall: false,
            allowed_project_ids: None,
            store: store.clone(),
            memory_queue: None,
            memory_scopes: Vec::new(),
            skills: Arc::new(worldbase_skills::SkillRegistry::new(vec![])),
            scheduler: Arc::new(worldbase_scheduler::Scheduler::new(store)),
            mcp: Arc::new(worldbase_mcp_client::McpManager::default()),
            projects: Arc::new(worldbase_project_runtime::ProjectRuntime::new(projects)),
            group_collaboration: None,
            subagent_runtime: None,
            plugins: None,
        }
    }

    #[test]
    fn project_server_start_does_not_install_when_flag_is_omitted() {
        assert!(!install_requested(&json!({ "project_id": "demo" })));
        assert!(!install_requested(&json!({ "project": "demo" })));
        assert!(!install_requested(
            &json!({ "project_id": "demo", "install": null })
        ));
        assert!(install_requested(
            &json!({ "project_id": "demo", "install": true })
        ));
        assert!(!install_requested(
            &json!({ "project_id": "demo", "install": false })
        ));
    }

    #[tokio::test]
    async fn target_project_prevents_new_project_creation() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), Some("existing-project"));

        let result = ProjectCreateTool
            .execute(json!({ "name": "another-project" }), &services)
            .await
            .unwrap();

        assert_eq!(result["success"], false);
        assert!(result["error"]
            .as_str()
            .unwrap_or_default()
            .contains("existing-project"));
        assert!(!temp.path().join("projects/another-project").exists());
    }

    #[tokio::test]
    async fn development_mode_allows_an_empty_project_without_lifecycle_side_effects() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), None);

        let result = ProjectCreateTool
            .execute(
                json!({
                    "name": "incremental shell",
                    "type": "fullstack",
                    "development_mode": true
                }),
                &services,
            )
            .await
            .unwrap();

        assert_eq!(result["success"], true);
        assert_eq!(result["ready"], false);
        assert_eq!(result["development_mode"], true);
        let project_id = result["projectId"].as_str().unwrap();
        let root = services.projects.project_root(project_id).unwrap();
        assert!(!root.join("package.json").exists());
        assert_eq!(root.join(".world-meta.json").is_file(), true);
        let meta: Value =
            serde_json::from_str(&std::fs::read_to_string(root.join(".world-meta.json")).unwrap())
                .unwrap();
        assert_eq!(meta["workflow"]["mode"], "development");
        assert_eq!(meta["workflow"]["incremental"], true);
    }

    #[tokio::test]
    async fn create_project_uses_electron_id_shape_and_completes_partial_next_template() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), None);
        let result = ProjectCreateTool
            .execute(
                json!({
                    "name": "Café Planner",
                    "type": "frontend",
                    "development_mode": true,
                    "build_and_start": false,
                    "files": {
                        "package.json": "{\"dependencies\":{\"next\":\"1\"}}",
                        "app/page.tsx": "export default function Page () { return <main>ok</main> }"
                    }
                }),
                &services,
            )
            .await
            .unwrap();
        assert_eq!(result["success"], true);
        let project_id = result["projectId"].as_str().unwrap();
        let mut parts = project_id.split('_');
        assert_eq!(parts.next(), Some("proj"));
        assert_eq!(parts.next(), Some("cafe"));
        assert_eq!(parts.next(), Some("planner"));
        let suffix = parts.next().unwrap_or_default();
        assert_eq!(suffix.len(), 8);
        assert!(suffix
            .chars()
            .all(|character| character.is_ascii_hexdigit()));
        let root = services.projects.project_root(project_id).unwrap();
        assert!(root.join("app/layout.tsx").is_file());
        assert!(root.join("app/globals.css").is_file());
        assert!(root.join("next.config.js").is_file());
        let package: Value =
            serde_json::from_str(&std::fs::read_to_string(root.join("package.json")).unwrap())
                .unwrap();
        assert_eq!(package["dependencies"]["next"], "^15.0.0");
        assert_eq!(package["scripts"]["start"], "next start");
    }

    #[tokio::test]
    async fn create_project_uses_hash_only_id_for_non_latin_name() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), None);
        let result = ProjectCreateTool
            .execute(
                json!({
                    "name": "笔记管理",
                    "type": "backend",
                    "development_mode": true,
                    "build_and_start": false
                }),
                &services,
            )
            .await
            .unwrap();
        let project_id = result["projectId"].as_str().unwrap();
        let suffix = project_id.strip_prefix("proj_").unwrap();
        assert_eq!(suffix.len(), 20);
        assert!(suffix
            .chars()
            .all(|character| character.is_ascii_hexdigit()));
    }

    #[tokio::test]
    async fn create_project_initializes_declared_sqlite_schema() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), None);
        let result = ProjectCreateTool
            .execute(
                json!({
                    "name": "notes data",
                    "type": "backend",
                    "development_mode": true,
                    "files": { "server.js": "console.log('ready')" },
                    "meta": {
                        "dataSchema": {
                            "database": "sqlite",
                            "dbPath": "data/notes.sqlite",
                            "tables": [{
                                "name": "notes",
                                "columns": [
                                    { "name": "id", "type": "INTEGER", "primaryKey": true, "autoIncrement": true },
                                    { "name": "body", "type": "TEXT", "notNull": true }
                                ]
                            }]
                        }
                    }
                }),
                &services,
            )
            .await
            .unwrap();

        assert_eq!(result["success"], true);
        let project_id = result["projectId"].as_str().unwrap();
        let root = services.projects.project_root(project_id).unwrap();
        let db = root.join("data/notes.sqlite");
        assert!(db.is_file());
        let connection = rusqlite::Connection::open(db).unwrap();
        let table_exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='notes'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(table_exists, 1);
    }

    #[tokio::test]
    async fn next_build_failure_is_reported_as_recoverable_stage() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), None);
        let result = ProjectCreateTool
            .execute(
                json!({
                    "name": "broken next",
                    "type": "frontend",
                    "install_dependencies": false,
                    "build_and_start": true,
                    "files": {
                        "package.json": "{\"scripts\":{\"build\":\"node -e \\\"process.exit(1)\\\"\"},\"dependencies\":{\"next\":\"1\"}}",
                        "next.config.js": "module.exports = { output: 'standalone' }",
                        "app/page.js": "export default function Page(){ return null }"
                    }
                }),
                &services,
            )
            .await
            .unwrap();

        assert_eq!(result["success"], false);
        assert_eq!(result["recoverable"], true);
        assert_eq!(result["stage"], "build");
        assert!(result["projectId"].as_str().is_some());
        assert!(result["output"].as_str().is_some());
    }

    #[tokio::test]
    async fn project_status_includes_runtime_build_and_recovery_fields() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), None);
        let project_id = "status-project";
        let root = temp.path().join("projects").join(project_id);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"dependencies":{"next":"15.0.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.join(".world-meta.json"),
            r#"{"id":"status-project","framework":"nextjs","buildStatus":"failed"}"#,
        )
        .unwrap();

        let result = ProjectStatusTool
            .execute(json!({ "project_id": project_id }), &services)
            .await
            .unwrap();

        assert_eq!(result["status"], "not_started");
        assert_eq!(result["framework"], "nextjs");
        assert_eq!(result["build_status"], "failed");
        assert_eq!(result["package_json_exists"], true);
        assert_eq!(result["node_modules_present"], false);
        assert_eq!(result["standalone_build_present"], false);
        assert_eq!(result["dependency_status"], "missing");
        assert_eq!(result["needs_rebuild"], true);
        assert_eq!(result["recommended_prepare_action"], "rebuild_project");
        assert_eq!(result["last_failure"]["source"], "build");
        assert_eq!(result["last_failure"]["phase"], "build_failed");
        assert_eq!(result["last_error_source"], "build");
        assert_eq!(result["last_error_phase"], "build_failed");
        assert_eq!(result["recommended_next_debug_step"], "check_build_output");
        assert_eq!(result["recent_error_logs"], json!([]));
    }

    #[tokio::test]
    async fn project_status_keeps_missing_project_response_compatible() {
        let temp = tempfile::tempdir().unwrap();
        let services = services(temp.path(), None);

        let result = ProjectStatusTool
            .execute(json!({ "project_id": "missing-project" }), &services)
            .await
            .unwrap();

        assert_eq!(result["status"], "not_started");
        assert_eq!(result["running"], false);
        assert_eq!(result["package_json_exists"], false);
        assert_eq!(result["dependency_status"], "not_applicable");
        assert_eq!(result["recommended_prepare_action"], "none");
        assert_eq!(result["recommended_next_debug_step"], "none");
        assert_eq!(result["recent_error_logs"], json!([]));
        assert!(result.get("framework").is_none());
        assert!(result.get("needs_rebuild").is_none());
    }

    #[test]
    fn create_project_schema_exposes_electron_lifecycle_options() {
        let schema = ProjectCreateTool.input_schema();
        let properties = schema["properties"].as_object().unwrap();
        for key in [
            "development_mode",
            "install_dependencies",
            "build_and_start",
            "cleanup_dependencies_on_success",
            "cleanup_build_cache_on_success",
        ] {
            assert!(
                properties.contains_key(key),
                "missing schema property {key}"
            );
        }
        assert_eq!(schema["required"], json!(["name", "type"]));
    }
}
