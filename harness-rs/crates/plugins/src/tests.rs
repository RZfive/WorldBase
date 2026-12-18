use crate::manifest::{minimal_manifest, minimal_manifest_json};
#[allow(unused_imports)]
use crate::PluginManifest;
use crate::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use worldbase_memory::Store;

const SAMPLE_CHAT_LUA: &str = r#"
local M = {}

function M.chat_build_request(ctx)
  log.info("building request")
  local headers = {
    ["Content-Type"] = "application/json",
  }
  if ctx.provider.api_key ~= nil and ctx.provider.api_key ~= "" then
    headers["Authorization"] = "Bearer " .. ctx.provider.api_key
  end
  return {
    method = "post",
    path = "/chat/completions",
    headers = headers,
    body = {
      model = ctx.request.model,
      messages = ctx.request.messages,
      tools = ctx.request.tools,
      stream = true,
      max_tokens = ctx.request.max_tokens,
      temperature = ctx.request.options.temperature,
      apiVersion = ctx.config.apiVersion,
    },
  }
end

function M.chat_parse_event(ctx, event)
  if event.data == "[DONE]" then
    return { done = true }
  end
  local ok, parsed = pcall(json.decode, event.data)
  if not ok or type(parsed) ~= "table" then return {} end
  local choice = parsed.choices and parsed.choices[1]
  if not choice then return {} end
  local delta = choice.delta or {}
  local out = {}
  if delta.content then out.text_delta = delta.content end
  if delta.reasoning_content then out.thinking_delta = delta.reasoning_content end
  if choice.finish_reason then out.finish_reason = choice.finish_reason end
  return out
end

function M.models_list(ctx)
  return {
    method = "GET",
    path = "/models",
    headers = { ["Authorization"] = "Bearer " .. ctx.provider.api_key },
  }
end

function M.models_parse(ctx, body)
  local out = {}
  for _, item in ipairs(body.data or {}) do
    out[#out + 1] = { id = item.id, name = item.name or item.id }
  end
  return { models = out }
end

return M
"#;

fn bmap(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn sample_manifest() -> Value {
    json!({
        "schemaVersion": 1,
        "id": "demo-chat",
        "name": "Demo Chat",
        "version": "1.0.0",
        "description": "Example provider plugin",
        "kind": "provider",
        "capabilities": ["provider.chat", "provider.models"],
        "luaApiVersion": 1,
        "entry": "main.lua",
        "configSchema": {
            "type": "object",
            "properties": {
                "apiVersion": { "type": "enum", "title": "API 版本", "description": "请求头里的版本号", "default": "2024-01-01", "enum": ["2024-01-01", "2023-06-01"] },
                "timeoutSeconds": { "type": "integer", "title": "超时（秒）", "default": 30, "minimum": 1, "maximum": 600 },
                "temperature": { "type": "number", "title": "默认温度", "default": 0.7, "minimum": 0, "maximum": 2 },
                "useStream": { "type": "boolean", "title": "启用流式", "default": true }
            },
            "required": ["apiVersion"]
        }
    })
}

fn sample_files() -> BTreeMap<String, String> {
    bmap(&[
        ("main.lua", SAMPLE_CHAT_LUA),
        ("lib/helper.lua", "return { ok = true }"),
        ("README.md", "# demo"),
        ("data.json", "{}"),
        ("notes.txt", "hi"),
    ])
}

fn store_in(temp: &TempDir) -> Arc<Store> {
    Arc::new(Store::open(&temp.path().join("store.sqlite")).unwrap())
}

fn registry_in(temp: &TempDir) -> PluginRegistry {
    PluginRegistry::new(store_in(temp), temp.path().join("plugins")).unwrap()
}

fn registry_with_store(temp: &TempDir) -> (PluginRegistry, Arc<Store>) {
    let store = store_in(temp);
    let reg = PluginRegistry::new(store.clone(), temp.path().join("plugins")).unwrap();
    (reg, store)
}

/// Create a standalone plugin directory (no plugin.json needed) for host tests.
fn host_dir(files: &[(&str, &str)]) -> (TempDir, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("plugin");
    fs::create_dir_all(&dir).unwrap();
    for (rel, content) in files {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }
    (temp, dir)
}

fn load_host(files: &[(&str, &str)]) -> (TempDir, Arc<PluginHost>) {
    let (temp, dir) = host_dir(files);
    let manifest = PluginManifest::from_value(&minimal_manifest_json("test-plugin")).unwrap();
    let host = PluginHost::load_dir(&dir, &manifest).unwrap();
    (temp, host)
}

fn manifest_for(id: &str, capabilities: &[&str], config_schema: Option<Value>) -> Value {
    let mut m = minimal_manifest_json(id);
    m["capabilities"] = json!(capabilities);
    if let Some(schema) = config_schema {
        m["configSchema"] = schema;
    }
    m
}

fn make_raw_dir(root: &Path, id: &str, manifest_text: &str, files: &[(&str, &str)]) {
    let dir = root.join(id);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("plugin.json"), manifest_text).unwrap();
    for (rel, content) in files {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }
}

// ---------------------------------------------------------------------------
// id / protocol / default dir
// ---------------------------------------------------------------------------

#[test]
fn plugin_ids_and_protocols() {
    assert!(is_valid_plugin_id("ab"));
    assert!(is_valid_plugin_id("demo-chat"));
    assert!(is_valid_plugin_id("a0-"));
    assert!(!is_valid_plugin_id("a"));
    assert!(!is_valid_plugin_id(""));
    assert!(!is_valid_plugin_id("Abc"));
    assert!(!is_valid_plugin_id("1abc"));
    assert!(!is_valid_plugin_id("-abc"));
    assert!(!is_valid_plugin_id("with_underscore"));
    assert!(!is_valid_plugin_id("with space"));
    assert!(!is_valid_plugin_id(&format!("a{}", "b".repeat(41))));
    assert!(is_valid_plugin_id(&format!("a{}", "b".repeat(40))));

    assert_eq!(
        plugin_id_from_protocol("plugin:demo-chat"),
        Some("demo-chat")
    );
    assert_eq!(plugin_id_from_protocol("plugin:"), None);
    assert_eq!(plugin_id_from_protocol("plugin:Bad"), None);
    assert_eq!(plugin_id_from_protocol("plugin:demo-chat/../x"), None);
    assert_eq!(plugin_id_from_protocol("openai-chat"), None);
    assert_eq!(plugin_id_from_protocol("pluginx:demo"), None);

    let dir = worldbase_default_plugins_dir();
    assert_eq!(dir.file_name().and_then(|n| n.to_str()), Some("plugins"));
}

// ---------------------------------------------------------------------------
// manifest + config schema + config apply
// ---------------------------------------------------------------------------

#[test]
fn manifest_parses_and_roundtrips() {
    let manifest = PluginManifest::from_value(&sample_manifest()).unwrap();
    assert_eq!(manifest.schema_version, 1);
    assert_eq!(manifest.id, "demo-chat");
    assert_eq!(manifest.entry, "main.lua");
    assert_eq!(manifest.lua_api_version, 1);
    assert!(manifest.has_capability("provider.chat"));
    assert!(manifest.has_capability("provider.models"));
    assert!(!manifest.has_capability("provider.other"));
    let value = manifest.to_value();
    assert!(value.get("schemaVersion").is_some());
    assert!(value.get("luaApiVersion").is_some());
    assert!(value.get("configSchema").is_some());
    assert!(value.get("schema_version").is_none());
    let again = PluginManifest::from_value(&value).unwrap();
    assert_eq!(again.id, manifest.id);

    // default entry
    let mut m = minimal_manifest_json("default-entry");
    m.as_object_mut().unwrap().remove("entry");
    let parsed = PluginManifest::from_value(&m).unwrap();
    assert_eq!(parsed.entry, "main.lua");

    // unknown capabilities allowed when at least one known exists
    let mut m = minimal_manifest_json("extra-cap");
    m["capabilities"] = json!(["provider.chat", "vendor.experimental"]);
    let parsed = PluginManifest::from_value(&m).unwrap();
    assert!(parsed.has_capability("vendor.experimental"));
}

#[test]
fn manifest_rejects_invalid_fields() {
    let cases: Vec<(Value, &str)> = vec![
        (json!([]), "object"),
        (
            {
                let mut m = sample_manifest();
                m.as_object_mut().unwrap().remove("schemaVersion");
                m
            },
            "schemaVersion",
        ),
        (
            {
                let mut m = sample_manifest();
                m["schemaVersion"] = json!(2);
                m
            },
            "schemaVersion",
        ),
        (
            {
                let mut m = sample_manifest();
                m["schemaVersion"] = json!("1");
                m
            },
            "schemaVersion",
        ),
        (
            {
                let mut m = sample_manifest();
                m["id"] = json!("Bad_ID");
                m
            },
            "id",
        ),
        (
            {
                let mut m = sample_manifest();
                m["id"] = json!("x");
                m
            },
            "id",
        ),
        (
            {
                let mut m = sample_manifest();
                m["name"] = json!("  ");
                m
            },
            "name",
        ),
        (
            {
                let mut m = sample_manifest();
                m["name"] = json!(5);
                m
            },
            "name",
        ),
        (
            {
                let mut m = sample_manifest();
                m["version"] = json!("");
                m
            },
            "version",
        ),
        (
            {
                let mut m = sample_manifest();
                m["version"] = json!("1.0 beta");
                m
            },
            "version",
        ),
        (
            {
                let mut m = sample_manifest();
                m.as_object_mut().unwrap().remove("description");
                m
            },
            "description",
        ),
        (
            {
                let mut m = sample_manifest();
                m["kind"] = json!("tool");
                m
            },
            "provider",
        ),
        (
            {
                let mut m = sample_manifest();
                m["capabilities"] = json!([]);
                m
            },
            "capabilities",
        ),
        (
            {
                let mut m = sample_manifest();
                m["capabilities"] = json!(["vendor.unknown"]);
                m
            },
            "capability",
        ),
        (
            {
                let mut m = sample_manifest();
                m["capabilities"] = json!(["provider.chat", ""]);
                m
            },
            "capabilities",
        ),
        (
            {
                let mut m = sample_manifest();
                m["capabilities"] = json!(["provider.chat", 3]);
                m
            },
            "capabilities",
        ),
        (
            {
                let mut m = sample_manifest();
                m["luaApiVersion"] = json!(2);
                m
            },
            "luaApiVersion",
        ),
        (
            {
                let mut m = sample_manifest();
                m.as_object_mut().unwrap().remove("luaApiVersion");
                m
            },
            "luaApiVersion",
        ),
        (
            {
                let mut m = sample_manifest();
                m["entry"] = json!("/abs.lua");
                m
            },
            "entry",
        ),
        (
            {
                let mut m = sample_manifest();
                m["entry"] = json!("../escape.lua");
                m
            },
            "entry",
        ),
        (
            {
                let mut m = sample_manifest();
                m["entry"] = json!("lib/init.txt");
                m
            },
            "entry",
        ),
        (
            {
                let mut m = sample_manifest();
                m["entry"] = json!(3);
                m
            },
            "entry",
        ),
    ];
    for (value, needle) in cases {
        let err = PluginManifest::from_value(&value).unwrap_err();
        assert_eq!(err.code, PluginErrorCode::InvalidManifest, "{value}");
        assert!(
            err.message.to_lowercase().contains(&needle.to_lowercase())
                || err.code_str().contains(needle),
            "expected message about {needle:?}, got {:?}",
            err.message
        );
    }
}

#[test]
fn config_schema_validation_errors() {
    let cases: Vec<(Value, &str)> = vec![
        (json!("nope"), "object"),
        (json!({ "type": "array" }), "object"),
        (json!({ "type": "object", "extra": 1 }), "unknown field"),
        (json!({ "type": "object", "properties": [] }), "properties"),
        (
            json!({ "type": "object", "properties": { "a": { "type": "date" } } }),
            "unsupported type",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "string", "unknown": true } } }),
            "unknown field",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "enum" } } }),
            "enum",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "enum", "enum": [] } } }),
            "empty",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "enum", "enum": ["x"], "default": "y" } } }),
            "default",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "string", "enum": ["x"] } } }),
            "enum",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "string", "minimum": 1 } } }),
            "minimum/maximum",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "number", "minimum": 5, "maximum": 1 } } }),
            "minimum",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "integer", "default": 1.5 } } }),
            "default",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "boolean", "default": "yes" } } }),
            "default",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "number", "default": 10, "maximum": 5 } } }),
            "default",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "string" } }, "required": ["b"] }),
            "not defined",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "string" } }, "required": "a" }),
            "required",
        ),
        (
            json!({ "type": "object", "properties": { "a": { "type": "string" } }, "required": ["a", "a"] }),
            "duplicate",
        ),
    ];
    for (schema, needle) in cases {
        let err = parse_config_schema(&schema).unwrap_err();
        assert!(
            err.to_lowercase().contains(&needle.to_lowercase()),
            "schema {schema}: expected {needle:?} in {err:?}"
        );
        // The same failure surfaces as InvalidManifest from the manifest parser.
        let mut m = minimal_manifest_json("schema-check");
        m["configSchema"] = schema;
        let err = PluginManifest::from_value(&m).unwrap_err();
        assert_eq!(err.code, PluginErrorCode::InvalidManifest);
        assert!(err.message.contains("configSchema"));
    }

    // valid schema with enum defaulting to its first value
    let schema = json!({
        "type": "object",
        "properties": {
            "mode": { "type": "enum", "enum": ["a", "b"] },
            "flag": { "type": "boolean" },
            "limit": { "type": "integer", "minimum": 0, "maximum": 10 }
        }
    });
    let parsed = parse_config_schema(&schema).unwrap();
    let mode = parsed.property("mode").unwrap();
    assert_eq!(mode.default, Some(json!("a")));
    let config = apply_config_strict(Some(&schema), &json!({})).unwrap();
    assert_eq!(config, json!({ "mode": "a" }));
}

#[test]
fn config_apply_strict_rules() {
    let schema = sample_manifest()["configSchema"].clone();
    let schema_ref = Some(&schema);

    let full = apply_config_strict(
        schema_ref,
        &json!({ "apiVersion": "2023-06-01", "timeoutSeconds": 5, "temperature": 0.0, "useStream": false, "extra": 1 }),
    )
    .unwrap();
    assert_eq!(
        full,
        json!({ "apiVersion": "2023-06-01", "timeoutSeconds": 5, "temperature": 0.0, "useStream": false })
    );

    // integer valued float is folded into a JSON integer
    let folded = apply_config_strict(schema_ref, &json!({ "timeoutSeconds": 12.0 })).unwrap();
    assert_eq!(folded["timeoutSeconds"], json!(12));

    let defaults = apply_config_strict(schema_ref, &json!({})).unwrap();
    assert_eq!(
        defaults,
        json!({ "apiVersion": "2024-01-01", "timeoutSeconds": 30, "temperature": 0.7, "useStream": true })
    );

    let err_cases = vec![
        (json!({ "timeoutSeconds": "30" }), "timeoutSeconds"),
        (json!({ "timeoutSeconds": 0 }), "timeoutSeconds"),
        (json!({ "timeoutSeconds": 601 }), "timeoutSeconds"),
        (json!({ "timeoutSeconds": 1.5 }), "timeoutSeconds"),
        (json!({ "temperature": "hot" }), "temperature"),
        (json!({ "temperature": 2.5 }), "temperature"),
        (json!({ "temperature": -0.1 }), "temperature"),
        (json!({ "useStream": "yes" }), "useStream"),
        (json!({ "apiVersion": "1999-01-01" }), "apiVersion"),
        (json!([]), "object"),
    ];
    for (input, field) in err_cases {
        let err = apply_config_strict(schema_ref, &input).unwrap_err();
        assert_eq!(err.code, PluginErrorCode::InvalidConfig, "{input}");
        assert!(
            err.message.contains(field),
            "expected field {field} in {:?}",
            err.message
        );
    }

    // required without a default
    let required_schema = json!({
        "type": "object",
        "properties": { "token": { "type": "string" }, "note": { "type": "string" } },
        "required": ["token"]
    });
    let rs = Some(&required_schema);
    assert!(apply_config_strict(rs, &json!({})).is_err());
    assert!(apply_config_strict(rs, &json!({ "token": "   " })).is_err());
    assert!(apply_config_strict(rs, &json!({ "token": null })).is_err());
    let ok = apply_config_strict(rs, &json!({ "token": "abc", "note": "" })).unwrap();
    assert_eq!(ok, json!({ "token": "abc", "note": "" }));

    // no schema => always {}
    assert_eq!(
        apply_config_strict(None, &json!({ "a": 1 })).unwrap(),
        json!({})
    );

    // lenient: invalid saved values fall back to defaults / are omitted
    let lenient = apply_config_lenient(
        Some(&schema),
        &json!({ "timeoutSeconds": "bad", "temperature": 1.2, "unknown": 1 }),
    );
    assert_eq!(
        lenient,
        json!({ "apiVersion": "2024-01-01", "timeoutSeconds": 30, "temperature": 1.2, "useStream": true })
    );
    let lenient_required = apply_config_lenient(Some(&required_schema), &json!({ "token": "  " }));
    assert_eq!(lenient_required, json!({}));
}

// ---------------------------------------------------------------------------
// request spec
// ---------------------------------------------------------------------------

#[test]
fn request_spec_validation() {
    let spec = validate_request_spec(&json!({
        "path": "/chat/completions",
        "headers": { "Authorization": "Bearer x", "X-Test": "1" },
        "body": { "model": "m" },
        "stream": true
    }))
    .unwrap();
    assert_eq!(spec.method, "POST");
    assert_eq!(spec.path, "/chat/completions");
    assert_eq!(
        spec.headers,
        vec![
            ("Authorization".to_string(), "Bearer x".to_string()),
            ("X-Test".to_string(), "1".to_string())
        ]
    );
    assert_eq!(
        spec.body,
        Some(RequestSpecBody::Json(json!({ "model": "m" })))
    );

    let get = validate_request_spec(&json!({ "method": "get", "path": "/models" })).unwrap();
    assert_eq!(get.method, "GET");
    assert_eq!(get.body, None);
    for method in ["PUT", "PATCH", "DELETE"] {
        let s = validate_request_spec(&json!({ "method": method.to_lowercase(), "path": "/x" }))
            .unwrap();
        assert_eq!(s.method, method);
    }

    let raw = validate_request_spec(&json!({ "path": "/raw", "body": "plain text" })).unwrap();
    assert_eq!(
        raw.body,
        Some(RequestSpecBody::Raw("plain text".to_string()))
    );

    let array = validate_request_spec(&json!({ "path": "/arr", "body": [1, 2] })).unwrap();
    assert_eq!(array.body, Some(RequestSpecBody::Json(json!([1, 2]))));

    let bad_cases: Vec<(Value, &str)> = vec![
        (json!([]), "object"),
        (json!({}), "path"),
        (json!({ "path": 3 }), "path"),
        (json!({ "path": "" }), "path"),
        (json!({ "path": "chat/completions" }), "start with"),
        (json!({ "path": "https://evil.example/x" }), "start with"),
        (json!({ "path": "//evil.example/x" }), "\"//\""),
        (json!({ "path": "/ok://evil" }), "absolute URL"),
        (json!({ "path": "/a\r\nX: 1" }), "CR/LF"),
        (json!({ "path": "/a\nb" }), "CR/LF"),
        (json!({ "path": "/a b" }), "whitespace"),
        (json!({ "path": "/a\\b" }), "backslash"),
        (
            json!({ "path": "/x", "method": "TRACE" }),
            "unsupported method",
        ),
        (json!({ "path": "/x", "method": 5 }), "method"),
        (json!({ "path": "/x", "headers": "nope" }), "headers"),
        (
            json!({ "path": "/x", "headers": { "Bad Name": "v" } }),
            "header name",
        ),
        (
            json!({ "path": "/x", "headers": { "X": "a\r\nb" } }),
            "CR/LF",
        ),
        (
            json!({ "path": "/x", "headers": { "X": 1 } }),
            "string value",
        ),
        (json!({ "path": "/x", "body": 42 }), "body"),
        (json!({ "path": "/x", "body": true }), "body"),
    ];
    for (value, needle) in bad_cases {
        let err = validate_request_spec(&value).unwrap_err();
        assert_eq!(err.code, PluginErrorCode::InvalidOutput, "{value}");
        assert_eq!(err.code_str(), "plugin_invalid_output");
        assert!(
            err.message.contains(needle),
            "expected {needle:?} in {:?} for {value}",
            err.message
        );
    }
}

// ---------------------------------------------------------------------------
// sandbox
// ---------------------------------------------------------------------------

#[tokio::test]
async fn sandbox_blocks_dangerous_globals() {
    let lua = r#"
function probe()
  return {
    io = io == nil,
    os = os == nil,
    package = package == nil,
    debug = debug == nil,
    load = load == nil,
    loadstring = loadstring == nil,
    loadfile = loadfile == nil,
    dofile = dofile == nil,
    collectgarbage = collectgarbage == nil,
    module = module == nil,
    warn = warn == nil,
    string_dump = string.dump == nil,
    print_ok = type(print) == "function",
    json_ok = type(json) == "table" and type(json.encode) == "function" and type(json.decode) == "function",
    log_ok = type(log) == "table" and type(log.info) == "function" and type(log.warn) == "function" and type(log.error) == "function",
    require_ok = type(require) == "function",
    string_ok = type(string.format) == "function",
    table_ok = type(table.concat) == "function",
    math_ok = type(math.floor) == "function",
    utf8_ok = type(utf8.len) == "function",
    coroutine_ok = type(coroutine.create) == "function",
  }
end
"#;
    let (_temp, host) = load_host(&[("main.lua", lua)]);
    assert!(host.has_hook("probe"));
    let value = host.call("probe", vec![]).await.unwrap();
    let obj = value.as_object().unwrap();
    for key in [
        "io",
        "os",
        "package",
        "debug",
        "load",
        "loadstring",
        "loadfile",
        "dofile",
        "collectgarbage",
        "module",
        "warn",
        "string_dump",
        "print_ok",
        "json_ok",
        "log_ok",
        "require_ok",
        "string_ok",
        "table_ok",
        "math_ok",
        "utf8_ok",
        "coroutine_ok",
    ] {
        assert_eq!(obj[key], json!(true), "check {key} failed: {value}");
    }
}

#[tokio::test]
async fn sandbox_json_log_and_print() {
    let lua = r#"
function json_roundtrip()
  local encoded = json.encode({ a = 1, b = { "x", "y" }, c = true, d = "hi" })
  local decoded = json.decode('{"n": 3, "arr": [1,2], "s": "ok", "missing": null}')
  local bad_encode_ok = pcall(json.encode, function() end)
  local bad_decode_ok = pcall(json.decode, "{not json")
  return {
    encoded = encoded,
    pretty = json.encode({ a = 1 }, true),
    n = decoded.n,
    arr_type = type(decoded.arr),
    arr_len = #decoded.arr,
    s = decoded.s,
    missing_is_nil = decoded.missing == nil,
    roundtrip = json.decode(encoded).b[2],
    empty_obj = json.encode({}),
    empty_arr = json.encode(json.decode("[]")),
    nil_encode = json.encode(nil),
    bad_encode_ok = bad_encode_ok,
    bad_decode_ok = bad_decode_ok,
  }
end

function echo(ctx)
  return ctx
end

function emit()
  log.info("hello", { a = 1 })
  log.warn("warn me")
  log.error("bad %d")
  print("printed", 42)
  log.info(string.rep("x", 3000))
  return true
end

function flood()
  for i = 1, 205 do log.info("line " .. i) end
  return true
end
"#;
    let (_temp, host) = load_host(&[("main.lua", lua)]);

    let out = host.call("json_roundtrip", vec![]).await.unwrap();
    let encoded: Value = serde_json::from_str(out["encoded"].as_str().unwrap()).unwrap();
    assert_eq!(
        encoded,
        json!({ "a": 1, "b": ["x", "y"], "c": true, "d": "hi" })
    );
    assert!(out["pretty"].as_str().unwrap().contains('\n'));
    assert_eq!(out["n"], json!(3));
    assert_eq!(out["arr_type"], json!("table"));
    assert_eq!(out["arr_len"], json!(2));
    assert_eq!(out["s"], json!("ok"));
    assert_eq!(out["missing_is_nil"], json!(true));
    assert_eq!(out["roundtrip"], json!("y"));
    assert_eq!(out["empty_obj"], json!("{}"));
    assert_eq!(out["empty_arr"], json!("[]"));
    assert_eq!(out["nil_encode"], json!("null"));
    assert_eq!(out["bad_encode_ok"], json!(false));
    assert_eq!(out["bad_decode_ok"], json!(false));

    // serde roundtrip through hook args, including empty arrays
    let arg = json!({
        "a": [1, 2, 3],
        "empty": [],
        "s": "x",
        "n": 1.5,
        "t": true,
        "nested": { "k": "v" }
    });
    let echoed = host.call("echo", vec![arg.clone()]).await.unwrap();
    assert_eq!(echoed, arg);

    // logs: levels, non-string args, print, truncation, ring buffer
    let mut state_logs = host.logs();
    assert!(state_logs.is_empty());
    host.call("emit", vec![]).await.unwrap();
    host.call("flood", vec![]).await.unwrap();
    state_logs = host.logs();
    assert_eq!(state_logs.len(), 200);
    assert_eq!(state_logs[0].message, "line 6");
    assert_eq!(state_logs[199].message, "line 205");
    assert!(state_logs.iter().all(|e| e.ts > 0));
    assert!(state_logs.iter().all(|e| e.level == "info"));
    assert!(state_logs.iter().all(|e| e.message.chars().count() <= 2000));

    // separate host to inspect the emit entries directly
    let (_temp2, host2) = load_host(&[("main.lua", lua)]);
    host2.call("emit", vec![]).await.unwrap();
    let logs = host2.logs();
    assert_eq!(logs.len(), 5);
    assert_eq!(logs[0].level, "info");
    assert_eq!(logs[0].message, "hello {\"a\":1}");
    assert_eq!(logs[1].level, "warn");
    assert_eq!(logs[1].message, "warn me");
    assert_eq!(logs[2].level, "error");
    assert_eq!(logs[2].message, "bad %d");
    assert_eq!(logs[3].level, "info");
    assert_eq!(logs[3].message, "printed\t42");
    assert_eq!(logs[4].message.chars().count(), 2000);
}

#[tokio::test]
async fn sandbox_require_rules() {
    let main_lua = r#"
function use_dot()
  local helper = require("lib.helper")
  return { value = helper.value, sum = helper.add(2, 3) }
end

function use_slash()
  local helper = require("lib/helper")
  return helper.value
end

function use_ext()
  return require("lib/helper.lua").value
end

function cached()
  local before = _G.__helper_loads or 0
  local a = require("lib.helper")
  local b = require("lib.helper")
  local after = _G.__helper_loads or 0
  return { before = before, after = after, same = a == b }
end

function nil_module()
  return require("lib.nilmod")
end

function try_require(name)
  local ok, err = pcall(require, name)
  return { ok = ok, err = tostring(err) }
end

return {
  use_dot = use_dot,
  use_slash = use_slash,
  use_ext = use_ext,
  cached = cached,
  nil_module = nil_module,
  try_require = try_require,
}
"#;
    let helper = r#"
_G.__helper_loads = (_G.__helper_loads or 0) + 1
return { value = 42, add = function(a, b) return a + b end }
"#;
    let (temp, dir) = host_dir(&[
        ("main.lua", main_lua),
        ("lib/helper.lua", helper),
        ("lib/nilmod.lua", "return nil"),
        ("lib/data.json", "{}"),
    ]);
    let manifest = PluginManifest::from_value(&minimal_manifest_json("req-plugin")).unwrap();
    let host = PluginHost::load_dir(&dir, &manifest).unwrap();

    let out = host.call("use_dot", vec![]).await.unwrap();
    assert_eq!(out, json!({ "value": 42, "sum": 5 }));
    assert_eq!(host.call("use_slash", vec![]).await.unwrap(), json!(42));
    assert_eq!(host.call("use_ext", vec![]).await.unwrap(), json!(42));

    // the module ran once (loaded by use_dot) and the cached value is returned
    let cached = host.call("cached", vec![]).await.unwrap();
    assert_eq!(cached["same"], json!(true));
    assert_eq!(cached["before"], json!(1));
    assert_eq!(cached["after"], json!(1));

    // nil module result is cached as true
    assert_eq!(host.call("nil_module", vec![]).await.unwrap(), json!(true));

    for bad in [
        "/etc/passwd",
        "../escape",
        "lib/../../escape",
        "..",
        "lib\\helper",
        "lib/helper.lua.bak",
        "lib/data.json",
        "",
        "lib/../lib/helper",
        "lib//helper",
    ] {
        let out = host.call("try_require", vec![json!(bad)]).await.unwrap();
        assert_eq!(
            out["ok"],
            json!(false),
            "require({bad:?}) should fail: {out}"
        );
        assert!(!out["err"].as_str().unwrap().is_empty());
    }
    // NUL in module name
    let out = host
        .call("try_require", vec![json!("lib\u{0}helper")])
        .await
        .unwrap();
    assert_eq!(out["ok"], json!(false));
    // missing module with valid name
    let out = host
        .call("try_require", vec![json!("lib.missing")])
        .await
        .unwrap();
    assert_eq!(out["ok"], json!(false));
    // a .json file cannot be required (only .lua resolution)
    let out = host
        .call("try_require", vec![json!("lib.data.json")])
        .await
        .unwrap();
    assert_eq!(out["ok"], json!(false));

    drop(host);
    drop(temp);
}

#[test]
fn symlinks_are_rejected() {
    // symlink file inside the plugin directory
    let (temp, dir) = host_dir(&[("main.lua", "function f() return 1 end")]);
    let outside = temp.path().join("outside.lua");
    fs::write(&outside, "return { secret = true }").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, dir.join("link.lua")).unwrap();
    #[cfg(unix)]
    {
        let manifest = minimal_manifest("link-plugin");
        let err = PluginHost::load_dir(&dir, &manifest).err().unwrap();
        assert_eq!(err.code, PluginErrorCode::InvalidFile);
        assert!(err.message.contains("symlink"), "{}", err.message);

        // symlink directory as the plugin directory itself
        let link_dir = temp.path().join("plugin-link");
        std::os::unix::fs::symlink(&dir, &link_dir).unwrap();
        let err = PluginHost::load_dir(&link_dir, &manifest).err().unwrap();
        assert_eq!(err.code, PluginErrorCode::InvalidFile);
        assert!(err.message.contains("symlink"), "{}", err.message);
    }
}

#[tokio::test]
async fn sandbox_timeout_and_instruction_limit() {
    let lua = r#"
function spin()
  while true do end
end

function ping()
  return "pong"
end
"#;
    let (_temp, host) = load_host(&[("main.lua", lua)]);

    // call_with_timeout works for a fast hook
    assert_eq!(
        host.call_with_timeout("ping", vec![], Duration::from_millis(500))
            .await
            .unwrap(),
        json!("pong")
    );

    // a tight loop with a wide instruction budget hits the wall-clock deadline
    let started = Instant::now();
    let err = host
        .call_with_limits("spin", vec![], Duration::from_millis(120), u64::MAX)
        .await
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::Timeout);
    assert_eq!(err.code_str(), "plugin_timeout");
    assert!(started.elapsed() < Duration::from_secs(3));

    // worker recovers after the timeout
    assert_eq!(host.call("ping", vec![]).await.unwrap(), json!("pong"));

    let err = host
        .call_with_limits("spin", vec![], Duration::from_secs(5), 100_000)
        .await
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::ResourceLimit);
    assert_eq!(err.code_str(), "plugin_resource_limit");

    assert_eq!(host.call("ping", vec![]).await.unwrap(), json!("pong"));
}

#[tokio::test]
async fn sandbox_limits_cannot_be_caught_by_pcall_or_coroutines() {
    let lua = r#"
function spin_pcall()
  while true do
    pcall(function() while true do end end)
  end
end

function spin_coroutine()
  local co = coroutine.create(function() while true do end end)
  coroutine.resume(co)
end

function spin_wrap()
  coroutine.wrap(function() while true do end end)()
end

function coroutine_ok()
  local co = coroutine.wrap(function()
    coroutine.yield(1)
    return 2
  end)
  local a = co()
  local b = co()
  return { a, b }
end

function ping()
  return "pong"
end
"#;
    let (_temp, host) = load_host(&[("main.lua", lua)]);

    assert_eq!(
        host.call("coroutine_ok", vec![]).await.unwrap(),
        json!([1, 2])
    );

    for hook in ["spin_pcall", "spin_coroutine", "spin_wrap"] {
        let started = Instant::now();
        let err = host
            .call_with_limits(hook, vec![], Duration::from_millis(400), 100_000)
            .await
            .unwrap_err();
        assert!(
            matches!(
                err.code,
                PluginErrorCode::ResourceLimit | PluginErrorCode::Timeout
            ),
            "{hook}: {err:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{hook} took {:?}",
            started.elapsed()
        );
        assert_eq!(host.call("ping", vec![]).await.unwrap(), json!("pong"));
    }

    // timeout variant for the pcall loop (huge instruction limit, short timeout)
    let started = Instant::now();
    let err = host
        .call_with_limits("spin_pcall", vec![], Duration::from_millis(150), u64::MAX)
        .await
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::Timeout, "{err:?}");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert_eq!(host.call("ping", vec![]).await.unwrap(), json!("pong"));
}

#[tokio::test]
async fn sandbox_memory_limit() {
    let lua = r#"
function blow()
  local t = {}
  local chunk = string.rep("a", 1024 * 1024)
  for i = 1, 10000 do
    t[i] = chunk .. i
  end
  return #t
end

function blow_pcall()
  while true do
    pcall(function() return string.rep("a", 1024 * 1024) .. "x" end)
  end
end

function ping()
  return "pong"
end
"#;
    let (_temp, host) = load_host(&[("main.lua", lua)]);
    let err = host
        .call_with_timeout("blow", vec![], Duration::from_secs(5))
        .await
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::ResourceLimit, "{err:?}");
    assert_eq!(err.code_str(), "plugin_resource_limit");

    let err = host
        .call_with_limits("blow_pcall", vec![], Duration::from_millis(800), 500_000)
        .await
        .unwrap_err();
    assert!(
        matches!(
            err.code,
            PluginErrorCode::ResourceLimit | PluginErrorCode::Timeout
        ),
        "{err:?}"
    );
    let _ = host.call("ping", vec![]).await;
}

#[tokio::test]
async fn sandbox_invalid_output_cases() {
    let lua = r#"
function huge()
  return string.rep("x", 2 * 1024 * 1024 + 1)
end

function just_fits()
  return string.rep("x", 2 * 1024 * 1024 - 2)
end

function returns_function()
  return function() end
end

function returns_nested()
  local t = {}
  for i = 1, 100 do
    t = { t }
  end
  return t
end

function nil_result()
  return nil
end

function mixed_keys()
  return { [1] = "a", ["b"] = 2 }
end

function sparse_keys()
  return { [2] = "x" }
end

function bool_key()
  return { [true] = 1 }
end
"#;
    let (_temp, host) = load_host(&[("main.lua", lua)]);

    let err = host.call("huge", vec![]).await.unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidOutput);
    assert_eq!(err.code_str(), "plugin_invalid_output");

    let fits = host.call("just_fits", vec![]).await.unwrap();
    assert_eq!(fits.as_str().unwrap().len(), 2 * 1024 * 1024 - 2);

    for hook in ["returns_function", "returns_nested"] {
        let err = host.call(hook, vec![]).await.unwrap_err();
        assert_eq!(err.code, PluginErrorCode::InvalidOutput, "{hook}: {err:?}");
    }

    assert_eq!(host.call("nil_result", vec![]).await.unwrap(), Value::Null);

    // mixed, sparse and non-string keys fail JSON conversion
    for hook in ["mixed_keys", "sparse_keys", "bool_key"] {
        let err = host.call(hook, vec![]).await.unwrap_err();
        assert_eq!(err.code, PluginErrorCode::InvalidOutput, "{hook}: {err:?}");
    }
}

#[tokio::test]
async fn host_load_variants_and_errors() {
    // globals style
    let (_temp, host) = load_host(&[("main.lua", "function ping() return 'global' end")]);
    assert!(host.has_hook("ping"));
    assert!(!host.has_hook("missing"));
    assert_eq!(host.call("ping", vec![]).await.unwrap(), json!("global"));

    // returned table style mixed with a global hook
    let lua = r#"
function global_hook() return "g" end
local function local_hook() return "l" end
return { table_hook = local_hook, helper_value = 5 }
"#;
    let (_temp2, host2) = load_host(&[("main.lua", lua)]);
    assert!(host2.has_hook("global_hook"));
    assert!(host2.has_hook("table_hook"));
    assert_eq!(host2.call("table_hook", vec![]).await.unwrap(), json!("l"));
    assert_eq!(host2.call("global_hook", vec![]).await.unwrap(), json!("g"));

    let err = host2.call("nope", vec![]).await.unwrap_err();
    assert_eq!(err.code, PluginErrorCode::MissingHook);
    assert_eq!(err.code_str(), "missing_hook");
    assert_eq!(host2.manifest().id, "test-plugin");

    // syntax error
    let (_t3, dir3) = host_dir(&[("main.lua", "function broken( end")]);
    let manifest = minimal_manifest("syn");
    let err = PluginHost::load_dir(&dir3, &manifest).err().unwrap();
    assert_eq!(err.code, PluginErrorCode::LuaSyntax);
    assert_eq!(err.code_str(), "lua_syntax");

    // runtime error during load
    let (_t4, dir4) = host_dir(&[("main.lua", "error('boom at load')")]);
    let err = PluginHost::load_dir(&dir4, &manifest).err().unwrap();
    assert_eq!(err.code, PluginErrorCode::LuaRuntime);
    assert!(err.message.contains("boom at load"), "{}", err.message);

    // missing entry file
    let (_t5, dir5) = host_dir(&[("other.lua", "return {}")]);
    let err = PluginHost::load_dir(&dir5, &manifest).err().unwrap();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);

    // error raised by a hook
    let (_t6, host6) = load_host(&[("main.lua", "function fail() error('kaboom') end")]);
    let err = host6.call("fail", vec![]).await.unwrap_err();
    assert_eq!(err.code, PluginErrorCode::LuaRuntime);
    assert!(err.message.contains("kaboom"), "{}", err.message);
}

#[test]
fn host_load_hits_limits_at_top_level() {
    let (_temp, dir) = host_dir(&[("main.lua", "while true do end")]);
    let manifest = minimal_manifest("spin-load");
    let started = Instant::now();
    let err = PluginHost::load_dir(&dir, &manifest).err().unwrap();
    assert!(
        matches!(
            err.code,
            PluginErrorCode::Timeout | PluginErrorCode::ResourceLimit
        ),
        "{err:?}"
    );
    assert!(started.elapsed() < Duration::from_secs(10));
}

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

#[test]
fn registry_save_list_get_delete() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);
    assert!(reg.list().is_empty());

    let saved = reg
        .save(sample_manifest(), sample_files(), Some("manual"))
        .unwrap();
    assert_eq!(saved.id, "demo-chat");
    assert_eq!(saved.name, "Demo Chat");
    assert!(saved.enabled);
    assert_eq!(saved.source, "manual");
    assert_eq!(
        saved.config,
        json!({ "apiVersion": "2024-01-01", "timeoutSeconds": 30, "temperature": 0.7, "useStream": true })
    );
    assert_eq!(saved.capabilities, vec!["provider.chat", "provider.models"]);
    assert_eq!(saved.lua_api_version, 1);
    assert!(saved.error.is_none());

    let dir = reg.root().join("demo-chat");
    assert_eq!(saved.dir, dir.to_string_lossy());
    assert!(dir.join("plugin.json").is_file());
    assert!(dir.join("main.lua").is_file());
    assert!(dir.join("lib/helper.lua").is_file());
    let manifest_on_disk: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("plugin.json")).unwrap()).unwrap();
    assert_eq!(manifest_on_disk["schemaVersion"], json!(1));
    assert_eq!(manifest_on_disk["luaApiVersion"], json!(1));
    assert_eq!(manifest_on_disk["id"], json!("demo-chat"));
    assert_eq!(manifest_on_disk["configSchema"]["type"], json!("object"));
    assert!(fs::read_to_string(dir.join("plugin.json"))
        .unwrap()
        .contains("\n  \"schemaVersion\""));

    // no staging/backup leftovers
    let leftovers: Vec<String> = fs::read_dir(reg.root())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with('.'))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");

    assert!(reg.exists("demo-chat"));
    assert!(!reg.exists("nope"));
    assert!(reg.is_enabled("demo-chat"));
    assert!(!reg.is_enabled("nope"));

    let listed = reg.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "demo-chat");
    assert_eq!(listed[0].dir, dir.to_string_lossy());

    let detail = reg.get("demo-chat").unwrap();
    assert_eq!(detail.summary.id, "demo-chat");
    assert_eq!(detail.manifest["id"], json!("demo-chat"));
    assert_eq!(detail.manifest["configSchema"]["type"], json!("object"));
    let paths: Vec<&str> = detail.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(
        paths,
        vec![
            "main.lua",
            "README.md",
            "data.json",
            "lib/helper.lua",
            "notes.txt"
        ]
    );
    assert_eq!(detail.files[0].content, SAMPLE_CHAT_LUA);
    assert_eq!(detail.files[0].size, SAMPLE_CHAT_LUA.len());
    assert_eq!(detail.files[1].content, "# demo");

    let err = reg.get("nope").unwrap_err();
    assert_eq!(err.code, PluginErrorCode::NotFound);
    assert_eq!(err.code_str(), "not_found");

    reg.delete("demo-chat").unwrap();
    assert!(!reg.exists("demo-chat"));
    assert!(!dir.exists());
    assert!(reg.list().is_empty());
    assert_eq!(
        reg.delete("demo-chat").unwrap_err().code,
        PluginErrorCode::NotFound
    );
}

#[test]
fn registry_save_replace_and_failure_keeps_old() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);

    let mut v1 = sample_manifest();
    v1["version"] = json!("1.0.0");
    reg.save(
        v1,
        bmap(&[("main.lua", SAMPLE_CHAT_LUA), ("old.txt", "old")]),
        Some("ai"),
    )
    .unwrap();
    reg.set_enabled("demo-chat", false).unwrap();

    let mut v2 = sample_manifest();
    v2["version"] = json!("2.0.0");
    let saved = reg
        .save(
            v2,
            bmap(&[("main.lua", SAMPLE_CHAT_LUA), ("new.txt", "new")]),
            None,
        )
        .unwrap();
    assert_eq!(saved.version, "2.0.0");
    // source preserved when omitted, enabled preserved on replace
    assert_eq!(saved.source, "ai");
    assert!(!saved.enabled);
    let detail = reg.get("demo-chat").unwrap();
    assert_eq!(detail.manifest["version"], json!("2.0.0"));
    let paths: Vec<&str> = detail.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["main.lua", "new.txt"]);

    // failing saves leave the previous version intact and clean up staging
    let mut v3 = sample_manifest();
    v3["version"] = json!("3.0.0");
    let err = reg
        .save(
            v3.clone(),
            bmap(&[("main.lua", "function broken( end")]),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::LuaSyntax);

    // missing required hooks
    let err = reg
        .save(
            v3.clone(),
            bmap(&[(
                "main.lua",
                "function chat_build_request(ctx) return { path = '/x' } end",
            )]),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::MissingHook);

    // entry missing from files
    let err = reg
        .save(v3.clone(), bmap(&[("other.lua", "return {}")]), None)
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);

    // invalid manifest
    let mut bad = v3.clone();
    bad["kind"] = json!("tool");
    let err = reg
        .save(bad, bmap(&[("main.lua", SAMPLE_CHAT_LUA)]), None)
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidManifest);

    // invalid source
    let err = reg
        .save(
            sample_manifest(),
            bmap(&[("main.lua", SAMPLE_CHAT_LUA)]),
            Some("user"),
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidManifest);

    let detail = reg.get("demo-chat").unwrap();
    assert_eq!(detail.manifest["version"], json!("2.0.0"));
    let names: Vec<String> = fs::read_dir(reg.root())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, vec!["demo-chat"]);
    assert!(!reg.is_enabled("demo-chat"));
}

#[test]
fn registry_file_rules() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);
    let manifest = manifest_for("rules", &["provider.chat"], None);
    let chat = "function chat_build_request(ctx) return { path = '/x' } end\nfunction chat_parse_event(ctx, e) return {} end";

    assert_eq!(validate_plugin_file_path("lib/helper.lua").is_ok(), true);
    assert!(is_supported_plugin_file("readme.md"));
    assert!(!is_supported_plugin_file("readme.MD"));
    assert!(!is_supported_plugin_file("noext"));
    assert!(validate_plugin_file_path("plugin.json").is_ok());
    for (bad, _) in [
        ("", "empty"),
        ("/abs.lua", "relative"),
        ("../x.lua", ".."),
        ("a/./b.lua", "'.'"),
        ("a//b.lua", "empty segment"),
        ("a\\b.lua", "'/'"),
        ("a/", "end with"),
        (".hidden.lua", "hidden"),
        ("a/.hidden.lua", "hidden"),
        ("a.exe", "extension"),
        ("a.LUA", "extension"),
        ("a", "extension"),
    ] {
        assert!(
            validate_plugin_file_path(bad).is_err(),
            "{bad:?} should be rejected"
        );
    }

    let err = reg
        .save(
            manifest.clone(),
            bmap(&[("main.lua", chat), ("plugin.json", "{}")]),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);
    assert!(err.message.contains("plugin.json"));

    for bad_path in [
        "../evil.lua",
        "/abs.lua",
        "a//b.lua",
        "a/./b.lua",
        "a\\b.lua",
        ".hidden.lua",
        "a/../b.lua",
        "evil.sh",
        "upper.LUA",
        "noext",
    ] {
        let err = reg
            .save(
                manifest.clone(),
                bmap(&[("main.lua", chat), (bad_path, "x")]),
                None,
            )
            .unwrap_err();
        assert_eq!(
            err.code,
            PluginErrorCode::InvalidFile,
            "{bad_path}: {err:?}"
        );
    }

    // oversized single file
    let big = "x".repeat(256 * 1024 + 1);
    let err = reg
        .save(
            manifest.clone(),
            bmap(&[("main.lua", chat), ("big.txt", &big)]),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);

    // exactly at the per-file limit is fine
    let limit = "x".repeat(256 * 1024);
    reg.save(
        manifest.clone(),
        bmap(&[("main.lua", chat), ("limit.txt", &limit)]),
        None,
    )
    .unwrap();
    reg.delete("rules").unwrap();

    // total size limit (1 MiB)
    let chunk = "y".repeat(250 * 1024);
    let mut total_files = bmap(&[("main.lua", chat)]);
    for i in 0..5 {
        total_files.insert(format!("part{i}.txt"), chunk.clone());
    }
    let err = reg.save(manifest.clone(), total_files, None).unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);
    assert!(err.message.contains("total size"), "{}", err.message);

    // file count limit (64 source files)
    let mut many = bmap(&[("main.lua", chat)]);
    for i in 0..64 {
        many.insert(format!("f{i}.txt"), "x".to_string());
    }
    let err = reg.save(manifest.clone(), many, None).unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);
    assert!(err.message.contains("too many"), "{}", err.message);

    let mut max_ok = bmap(&[("main.lua", chat)]);
    for i in 0..63 {
        max_ok.insert(format!("f{i}.txt"), "x".to_string());
    }
    reg.save(manifest, max_ok, None).unwrap();
}

#[test]
fn registry_manifest_and_hook_validation() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);

    let chat_only_build = "function chat_build_request(ctx) return { path = '/x' } end";
    let err = reg
        .save(
            manifest_for("hook-check-1", &["provider.chat"], None),
            bmap(&[("main.lua", chat_only_build)]),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::MissingHook);
    assert!(err.message.contains("chat_parse"));

    let err = reg
        .save(
            manifest_for("hook-check-2", &["provider.chat"], None),
            bmap(&[(
                "main.lua",
                "function chat_parse_event(ctx, e) return {} end",
            )]),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::MissingHook);
    assert!(err.message.contains("chat_build_request"));

    let err = reg
        .save(
            manifest_for("hook-check-3", &["provider.models"], None),
            bmap(&[(
                "main.lua",
                "function models_list(ctx) return { path = '/models' } end",
            )]),
            None,
        )
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::MissingHook);
    assert!(err.message.contains("models_parse"));

    // chat with chat_parse_response instead of chat_parse_event is valid
    let ok = "function chat_build_request(ctx) return { path = '/x' } end\nfunction chat_parse_response(ctx, body) return {} end";
    reg.save(
        manifest_for("chat-response", &["provider.chat"], None),
        bmap(&[("main.lua", ok)]),
        None,
    )
    .unwrap();

    // models-only plugin saves fine
    let models_lua = "function models_list(ctx) return { path = '/models' } end\nfunction models_parse(ctx, body) return {} end";
    reg.save(
        manifest_for("models-only", &["provider.models"], None),
        bmap(&[("main.lua", models_lua)]),
        None,
    )
    .unwrap();

    // hooks returned from a table work too
    let table_hooks = "return {\n  chat_build_request = function(ctx) return { path = '/x' } end,\n  chat_parse_event = function(ctx, e) return {} end,\n}";
    reg.save(
        manifest_for("table-hooks", &["provider.chat"], None),
        bmap(&[("main.lua", table_hooks)]),
        None,
    )
    .unwrap();

    // invalid manifest kinds / capabilities
    let mut bad = minimal_manifest_json("bad-kind");
    bad["kind"] = json!("tool");
    let err = reg.save(bad, bmap(&[("main.lua", ok)]), None).unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidManifest);
}

#[test]
fn registry_config_persistence_and_cross_instance() {
    let temp = tempfile::tempdir().unwrap();
    let (reg, store) = registry_with_store(&temp);
    reg.save(sample_manifest(), sample_files(), Some("manual"))
        .unwrap();

    assert_eq!(
        reg.get_config("demo-chat").unwrap(),
        json!({ "apiVersion": "2024-01-01", "timeoutSeconds": 30, "temperature": 0.7, "useStream": true })
    );

    let updated = reg
        .set_config(
            "demo-chat",
            json!({ "apiVersion": "2023-06-01", "timeoutSeconds": 5, "unknown": "drop me" }),
        )
        .unwrap();
    assert_eq!(
        updated.config,
        json!({ "apiVersion": "2023-06-01", "timeoutSeconds": 5, "temperature": 0.7, "useStream": true })
    );
    assert_eq!(updated.source, "manual");
    assert!(updated.enabled);

    // set_config preserves enabled=false and source
    reg.set_enabled("demo-chat", false).unwrap();
    let updated = reg
        .set_config("demo-chat", json!({ "useStream": false }))
        .unwrap();
    assert!(!updated.enabled);
    assert_eq!(updated.source, "manual");

    // invalid config errors carry invalid_config and the field name
    let err = reg
        .set_config("demo-chat", json!({ "timeoutSeconds": 0 }))
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidConfig);
    assert_eq!(err.code_str(), "invalid_config");
    assert!(err.message.contains("timeoutSeconds"), "{}", err.message);
    let err = reg
        .set_config("demo-chat", json!({ "apiVersion": "nope" }))
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidConfig);
    let err = reg
        .set_config("demo-chat", json!({ "temperature": "warm" }))
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidConfig);
    let err = reg.set_config("nope", json!({})).unwrap_err();
    assert_eq!(err.code, PluginErrorCode::NotFound);

    // persisted settings shape
    let raw = store.get_setting(SETTINGS_KEY).unwrap().unwrap();
    let entry = &raw["demo-chat"];
    assert_eq!(entry["enabled"], json!(false));
    assert_eq!(entry["source"], json!("manual"));
    assert_eq!(entry["config"]["useStream"], json!(false));

    // new registry instance over the same store/root sees the same state
    drop(reg);
    let reg2 = PluginRegistry::new(store.clone(), temp.path().join("plugins")).unwrap();
    let summary = &reg2.list()[0];
    assert!(!summary.enabled);
    assert_eq!(summary.source, "manual");
    assert_eq!(summary.config["useStream"], json!(false));
    assert_eq!(
        reg2.get_config("demo-chat").unwrap(),
        json!({ "apiVersion": "2024-01-01", "timeoutSeconds": 30, "temperature": 0.7, "useStream": false })
    );

    // required-without-default plugin
    let required_schema = json!({
        "type": "object",
        "properties": { "token": { "type": "string" }, "note": { "type": "string" } },
        "required": ["token"]
    });
    reg2.save(
        manifest_for("req-plugin", &["provider.chat"], Some(required_schema)),
        bmap(&[(
            "main.lua",
            "function chat_build_request(ctx) return { path = '/x' } end\nfunction chat_parse_event(ctx, e) return {} end",
        )]),
        None,
    )
    .unwrap();
    assert_eq!(
        reg2.get_config("req-plugin").unwrap_err().code,
        PluginErrorCode::InvalidConfig
    );
    let err = reg2.set_config("req-plugin", json!({})).unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidConfig);
    assert!(err.message.contains("token"));
    let err = reg2
        .set_config("req-plugin", json!({ "token": "   " }))
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidConfig);
    let saved = reg2
        .set_config(
            "req-plugin",
            json!({ "token": "abc", "note": "n", "extra": 1 }),
        )
        .unwrap();
    assert_eq!(saved.config, json!({ "token": "abc", "note": "n" }));
    assert_eq!(
        reg2.get_config("req-plugin").unwrap(),
        json!({ "token": "abc", "note": "n" })
    );

    // plugin without a schema always has {}
    reg2.save(
        manifest_for("no-schema", &["provider.chat"], None),
        bmap(&[(
            "main.lua",
            "function chat_build_request(ctx) return { path = '/x' } end\nfunction chat_parse_event(ctx, e) return {} end",
        )]),
        None,
    )
    .unwrap();
    assert_eq!(reg2.get_config("no-schema").unwrap(), json!({}));
    let saved = reg2.set_config("no-schema", json!({ "a": 1 })).unwrap();
    assert_eq!(saved.config, json!({}));
    assert_eq!(reg2.get_config("no-schema").unwrap(), json!({}));
}

#[test]
fn registry_corrupt_plugin_listing_and_delete() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);

    // invalid JSON manifest
    let broken_dir = reg.root().join("broken");
    fs::create_dir_all(&broken_dir).unwrap();
    fs::write(broken_dir.join("plugin.json"), "{ not json").unwrap();
    // valid JSON but invalid manifest (has readable name/capabilities)
    let partial = json!({
        "name": "Partial",
        "version": "0.1",
        "kind": "provider",
        "capabilities": ["provider.chat"],
        "luaApiVersion": 1
    });
    make_raw_dir(
        reg.root(),
        "bad-manifest",
        &partial.to_string(),
        &[("main.lua", "return {}")],
    );
    // hidden staging/backup dirs and non-plugin files are ignored
    fs::create_dir_all(reg.root().join(".staging-x-1")).unwrap();
    fs::write(reg.root().join("readme.txt"), "not a plugin").unwrap();

    let listed = reg.list();
    let ids: Vec<&str> = listed.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, vec!["bad-manifest", "broken"]);
    let bad = &listed[0];
    assert_eq!(bad.name, "Partial");
    assert_eq!(bad.version, "0.1");
    assert!(bad.error.as_deref().unwrap().contains("schemaVersion"));
    assert!(bad.enabled);
    let broken = &listed[1];
    assert_eq!(broken.name, "broken");
    assert!(broken.error.as_deref().unwrap().contains("JSON"));

    assert_eq!(
        reg.get("broken").unwrap_err().code,
        PluginErrorCode::InvalidManifest
    );
    assert_eq!(
        reg.get("bad-manifest").unwrap_err().code,
        PluginErrorCode::InvalidManifest
    );
    assert!(reg.exists("broken"));

    let test_result = reg.test_offline("broken").unwrap();
    assert!(!test_result.ok);
    assert_eq!(test_result.checks[0].name, "manifest");
    assert!(!test_result.checks[0].ok);
    assert!(!test_result.errors.is_empty());

    reg.delete("broken").unwrap();
    reg.delete("bad-manifest").unwrap();
    assert!(reg.list().is_empty());
}

#[test]
fn registry_test_offline_pass_and_fail() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);
    reg.save(sample_manifest(), sample_files(), Some("ai"))
        .unwrap();

    let result = reg.test_offline("demo-chat").unwrap();
    assert!(result.ok, "{result:?}");
    assert!(result.errors.is_empty());
    let names: Vec<&str> = result.checks.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["load", "hooks", "chat_build_request", "models_list"]
    );
    assert!(result.checks.iter().all(|c| c.ok && c.message.is_none()));
    assert!(result.reply.is_none());
    assert!(result.usage.is_none());
    let serialized = serde_json::to_value(&result).unwrap();
    assert!(serialized.get("reply").is_none());
    assert!(serialized.get("usage").is_none());

    // the offline run wrote logs into the registry ring buffer
    let logs = reg.logs("demo-chat").unwrap();
    assert!(!logs.is_empty());
    assert_eq!(logs[0].message, "building request");
    assert_eq!(logs[0].level, "info");

    assert_eq!(
        reg.test_offline("nope").unwrap_err().code,
        PluginErrorCode::NotFound
    );

    // invalid request spec from chat_build_request
    let bad = "function chat_build_request(ctx) return { path = 'no-slash' } end\nfunction chat_parse_event(ctx, e) return {} end\nfunction models_list(ctx) return { path = '/models' } end\nfunction models_parse(ctx, b) return {} end";
    let mut manifest = sample_manifest();
    manifest["id"] = json!("bad-spec");
    reg.save(manifest.clone(), bmap(&[("main.lua", bad)]), None)
        .unwrap();
    let result = reg.test_offline("bad-spec").unwrap();
    assert!(!result.ok);
    let check = result
        .checks
        .iter()
        .find(|c| c.name == "chat_build_request")
        .unwrap();
    assert!(!check.ok);
    assert!(check.message.as_deref().unwrap().contains("path"));
    assert!(result
        .errors
        .iter()
        .any(|e| e.contains("chat_build_request")));
    let models_check = result
        .checks
        .iter()
        .find(|c| c.name == "models_list")
        .unwrap();
    assert!(models_check.ok);
    let serialized = serde_json::to_value(&result).unwrap();
    assert_eq!(serialized["ok"], json!(false));
    assert_eq!(serialized["checks"][2]["name"], json!("chat_build_request"));

    // models_list raising an error
    let failing = "function chat_build_request(ctx) return { path = '/x' } end\nfunction chat_parse_event(ctx, e) return {} end\nfunction models_list(ctx) error('no models') end\nfunction models_parse(ctx, b) return {} end";
    let mut manifest = sample_manifest();
    manifest["id"] = json!("failing-models");
    reg.save(manifest, bmap(&[("main.lua", failing)]), None)
        .unwrap();
    let result = reg.test_offline("failing-models").unwrap();
    assert!(!result.ok);
    let models_check = result
        .checks
        .iter()
        .find(|c| c.name == "models_list")
        .unwrap();
    assert!(!models_check.ok);
    assert!(models_check
        .message
        .as_deref()
        .unwrap()
        .contains("no models"));
    assert!(
        result
            .checks
            .iter()
            .find(|c| c.name == "chat_build_request")
            .unwrap()
            .ok
    );

    // plugin directory with hooks missing (written by hand, bypassing save)
    let manifest = manifest_for("manual-hooks", &["provider.chat"], None);
    make_raw_dir(
        reg.root(),
        "manual-hooks",
        &manifest.to_string(),
        &[(
            "main.lua",
            "function chat_build_request(ctx) return { path = '/x' } end",
        )],
    );
    let result = reg.test_offline("manual-hooks").unwrap();
    assert!(!result.ok);
    let hooks_check = result.checks.iter().find(|c| c.name == "hooks").unwrap();
    assert!(!hooks_check.ok);
    assert!(hooks_check
        .message
        .as_deref()
        .unwrap()
        .contains("chat_parse"));
    assert!(result.errors.iter().any(|e| e.contains("hooks")));
}

#[test]
fn registry_validate_package_cases() {
    let manifest = sample_manifest();
    let ok = PluginRegistry::validate_package(&manifest, &sample_files());
    assert!(ok.ok, "{:?}", ok.errors);
    assert!(ok.errors.is_empty());

    // invalid manifest
    let mut bad_manifest = manifest.clone();
    bad_manifest["id"] = json!("Not Valid");
    let res = PluginRegistry::validate_package(&bad_manifest, &sample_files());
    assert!(!res.ok);
    assert!(
        res.errors[0].contains("invalid_manifest"),
        "{:?}",
        res.errors
    );

    let mut bad_manifest = manifest.clone();
    bad_manifest["kind"] = json!("tool");
    let res = PluginRegistry::validate_package(&bad_manifest, &sample_files());
    assert!(!res.ok);
    assert!(res.errors[0].contains("invalid_manifest"));

    // invalid files
    let mut files = bmap(&[("wrong.lua", SAMPLE_CHAT_LUA)]);
    let res = PluginRegistry::validate_package(&manifest, &files);
    assert!(!res.ok);
    assert!(res.errors[0].contains("invalid_file"), "{:?}", res.errors);
    files.insert("main.lua".into(), SAMPLE_CHAT_LUA.into());
    files.insert("evil.exe".into(), "x".into());
    let res = PluginRegistry::validate_package(&manifest, &files);
    assert!(!res.ok);
    assert!(res.errors[0].contains("invalid_file"));

    // syntax error
    let mut files = sample_files();
    files.insert("main.lua".into(), "function broken( end".into());
    let res = PluginRegistry::validate_package(&manifest, &files);
    assert!(!res.ok);
    assert!(res.errors[0].contains("lua_syntax"), "{:?}", res.errors);

    // runtime error at load
    let mut files = sample_files();
    files.insert("main.lua".into(), "error('bad init')".into());
    let res = PluginRegistry::validate_package(&manifest, &files);
    assert!(!res.ok);
    assert!(res.errors[0].contains("lua_runtime"));

    // missing hooks
    let chat_only = bmap(&[(
        "main.lua",
        "function chat_build_request(ctx) return { path = '/x' } end",
    )]);
    let res = PluginRegistry::validate_package(&manifest, &chat_only);
    assert!(!res.ok);
    assert!(
        res.errors.iter().any(|e| e.contains("missing_hook")),
        "{:?}",
        res.errors
    );
    assert!(res.errors.iter().any(|e| e.contains("models_list")));

    // models-only works with its own capability set
    let models_manifest = manifest_for("models-only", &["provider.models"], None);
    let models_files = bmap(&[(
        "main.lua",
        "function models_list(ctx) return { path = '/models' } end\nfunction models_parse(ctx, b) return {} end",
    )]);
    let res = PluginRegistry::validate_package(&models_manifest, &models_files);
    assert!(res.ok, "{:?}", res.errors);
}

#[test]
fn registry_provider_plugins_and_detection() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);

    let mut a = sample_manifest();
    a["id"] = json!("alpha");
    let mut b = sample_manifest();
    b["id"] = json!("beta");
    b["configSchema"] = Value::Null;
    let mut c = sample_manifest();
    c["id"] = json!("models-only");
    c["capabilities"] = json!(["provider.models"]);
    let mut d = sample_manifest();
    d["id"] = json!("delta");
    d["configSchema"] = Value::Null;

    reg.save(a, sample_files(), Some("ai")).unwrap();
    reg.save(b, sample_files(), None).unwrap();
    let models_lua = "function models_list(ctx) return { path = '/models' } end\nfunction models_parse(ctx, b) return {} end";
    reg.save(c, bmap(&[("main.lua", models_lua)]), None)
        .unwrap();
    reg.save(d, sample_files(), None).unwrap();

    let plugin = reg.provider_plugin("alpha").unwrap();
    assert_eq!(plugin.id, "alpha");
    assert_eq!(plugin.manifest.id, "alpha");
    assert_eq!(plugin.dir, reg.root().join("alpha"));
    assert_eq!(
        plugin.config,
        json!({ "apiVersion": "2024-01-01", "timeoutSeconds": 30, "temperature": 0.7, "useStream": true })
    );
    assert!(plugin.host.has_hook("chat_build_request"));

    // saved config flows into the runtime config
    reg.set_config("alpha", json!({ "timeoutSeconds": 99 }))
        .unwrap();
    let plugin = reg.provider_plugin("alpha").unwrap();
    assert_eq!(plugin.config["timeoutSeconds"], json!(99));
    assert_eq!(plugin.config["apiVersion"], json!("2024-01-01"));

    // capability / kind checks
    let err = reg.provider_plugin("models-only").unwrap_err();
    assert_eq!(err.code, PluginErrorCode::Unsupported);
    let err = reg.provider_plugin("nope").unwrap_err();
    assert_eq!(err.code, PluginErrorCode::NotFound);
    let models = reg.models_plugin("models-only").unwrap();
    assert_eq!(models.id, "models-only");
    assert!(models.host.has_hook("models_parse"));
    assert_eq!(reg.models_plugin("alpha").unwrap().id, "alpha");

    // enabled flag gates loading
    reg.set_enabled("delta", false).unwrap();
    let err = reg.provider_plugin("delta").unwrap_err();
    assert_eq!(err.code, PluginErrorCode::Disabled);
    assert_eq!(err.code_str(), "disabled");
    let err = reg.models_plugin("delta").unwrap_err();
    assert_eq!(err.code, PluginErrorCode::Disabled);

    // detection: enabled, loadable, provider.chat plugins sorted by id
    let detection = reg.provider_plugins_for_detection();
    let ids: Vec<&str> = detection.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, vec!["alpha", "beta"]);

    // corrupt dir and failed plugin load are skipped
    let broken = reg.root().join("corrupt");
    fs::create_dir_all(&broken).unwrap();
    fs::write(broken.join("plugin.json"), "nope").unwrap();
    // a directory whose manifest is valid but whose lua fails to load
    let mut broken_lua = sample_manifest();
    broken_lua["id"] = json!("broken-lua");
    broken_lua["configSchema"] = Value::Null;
    make_raw_dir(
        reg.root(),
        "broken-lua",
        &broken_lua.to_string(),
        &[("main.lua", "function chat_build_request( end")],
    );
    let ids: Vec<String> = reg
        .provider_plugins_for_detection()
        .into_iter()
        .map(|p| p.id)
        .collect();
    assert_eq!(ids, vec!["alpha", "beta"]);

    // unsupported kind is never a provider plugin
    let err = reg.provider_plugin("corrupt").unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidManifest);
}

#[test]
fn registry_logs_ring_and_api() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);
    assert_eq!(
        reg.logs("nope").unwrap_err().code,
        PluginErrorCode::NotFound
    );

    let lua = r#"
function chat_build_request(ctx)
  log.info("build")
  log.warn("careful")
  log.error("oops")
  for i = 1, 205 do
    log.info("line " .. i)
  end
  return { path = "/chat/completions", method = "POST" }
end

function chat_parse_event(ctx, e) return {} end
"#;
    reg.save(
        manifest_for("noisy", &["provider.chat"], None),
        bmap(&[("main.lua", lua)]),
        None,
    )
    .unwrap();
    let result = reg.test_offline("noisy").unwrap();
    assert!(result.ok, "{result:?}");
    let logs = reg.logs("noisy").unwrap();
    assert_eq!(logs.len(), 200);
    // first messages were evicted; timestamps ascend
    assert_eq!(logs[0].message, "line 6");
    assert_eq!(logs[199].message, "line 205");
    assert!(logs.windows(2).all(|w| w[0].ts <= w[1].ts));
    assert!(logs.iter().all(|e| e.level == "info"));

    // levels appear when not flooded
    let lua2 = r#"
function chat_build_request(ctx)
  log.info("i")
  log.warn("w")
  log.error("e")
  return { path = "/x" }
end

function chat_parse_event(ctx, e) return {} end
"#;
    reg.save(
        manifest_for("levels", &["provider.chat"], None),
        bmap(&[("main.lua", lua2)]),
        None,
    )
    .unwrap();
    assert!(reg.test_offline("levels").unwrap().ok);
    let logs = reg.logs("levels").unwrap();
    let levels: Vec<&str> = logs.iter().map(|e| e.level.as_str()).collect();
    assert_eq!(levels, vec!["info", "warn", "error"]);
    let messages: Vec<&str> = logs.iter().map(|e| e.message.as_str()).collect();
    assert_eq!(messages, vec!["i", "w", "e"]);

    // delete clears the log buffer
    reg.delete("levels").unwrap();
    assert_eq!(
        reg.logs("levels").unwrap_err().code,
        PluginErrorCode::NotFound
    );
}

#[cfg(unix)]
#[test]
fn registry_delete_and_save_refuse_symlinks_and_traversal() {
    let temp = tempfile::tempdir().unwrap();
    let reg = registry_in(&temp);
    let outside = temp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "keep").unwrap();

    std::os::unix::fs::symlink(&outside, reg.root().join("linkplug")).unwrap();
    assert!(!reg.exists("linkplug"));
    let err = reg.delete("linkplug").unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);
    assert!(outside.join("keep.txt").is_file());
    assert_eq!(
        reg.delete("../outside").unwrap_err().code,
        PluginErrorCode::NotFound
    );
    assert_eq!(
        reg.delete("Bad").unwrap_err().code,
        PluginErrorCode::NotFound
    );

    // saving over a symlinked target refuses and leaves the outside dir alone
    let mut manifest = sample_manifest();
    manifest["id"] = json!("linkplug");
    manifest["configSchema"] = Value::Null;
    let err = reg
        .save(manifest, bmap(&[("main.lua", SAMPLE_CHAT_LUA)]), None)
        .unwrap_err();
    assert_eq!(err.code, PluginErrorCode::InvalidFile);
    assert!(outside.join("keep.txt").is_file());
    let leftovers: Vec<String> = fs::read_dir(reg.root())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with('.'))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}
