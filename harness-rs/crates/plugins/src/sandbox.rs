use crate::files::{read_text_file, scan_plugin_dir, MAX_FILE_BYTES};
use crate::manifest::PluginManifest;
use crate::request_spec::MAX_RETURN_BYTES;
use crate::types::PluginLogEntry;
use crate::{PluginError, PluginErrorCode, PluginResult};
use chrono::Utc;
use mlua::{
    Debug, Function, HookTriggers, Lua, LuaOptions, LuaSerdeExt, MultiValue, SerializeOptions,
    StdLib, Table, Value, VmState,
};
use serde_json::Value as JsonValue;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::c_void;
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Default wall-clock limit for one Lua hook invocation.
pub(crate) const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);
/// Default instruction-count limit for one Lua hook invocation.
pub(crate) const DEFAULT_INSTRUCTION_LIMIT: u64 = 20_000_000;
/// Lua memory limit per plugin Lua state.
const MEMORY_LIMIT_BYTES: usize = 128 * 1024 * 1024;
/// Hook fires every N VM instructions to count instructions and check limits.
const INSTRUCTION_STEP: u32 = 10_000;
/// Ring buffer size per plugin.
pub(crate) const MAX_LOG_ENTRIES: usize = 200;
/// Characters kept from a single log line.
const MAX_LOG_CHARS: usize = 2000;
/// Maximum nesting depth of Lua tables converted to JSON.
const MAX_JSON_DEPTH: usize = 64;
/// Maximum number of values inspected for one JSON conversion.
const MAX_JSON_NODES: usize = 2_000_000;
/// Default timeout for loading the entry chunk and running top-level Lua.
const LOAD_TIMEOUT: Duration = Duration::from_secs(5);

const REASON_NONE: u8 = 0;
const REASON_INSTRUCTIONS: u8 = 1;
const REASON_TIMEOUT: u8 = 2;
const REASON_CANCELLED: u8 = 3;
const REASON_MEMORY: u8 = 4;

pub(crate) type LogBuffer = Arc<Mutex<VecDeque<PluginLogEntry>>>;

struct ExecState {
    start: Instant,
    instruction_count: AtomicU64,
    instruction_limit: AtomicU64,
    deadline_ns: AtomicU64,
    timeout_ms: AtomicU64,
    reason: AtomicU8,
    active_gen: AtomicU64,
    cancel_gen: AtomicU64,
}

impl ExecState {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            instruction_count: AtomicU64::new(0),
            instruction_limit: AtomicU64::new(DEFAULT_INSTRUCTION_LIMIT),
            deadline_ns: AtomicU64::new(u64::MAX),
            timeout_ms: AtomicU64::new(DEFAULT_TIMEOUT.as_millis() as u64),
            reason: AtomicU8::new(REASON_NONE),
            active_gen: AtomicU64::new(0),
            cancel_gen: AtomicU64::new(0),
        }
    }

    fn now_ns(&self) -> u64 {
        self.start.elapsed().as_nanos().min(u64::MAX as u128) as u64
    }

    fn begin(&self, gen: u64, timeout: Duration, limit: u64) {
        let timeout_ns = timeout.as_nanos().min(u64::MAX as u128) as u64;
        self.instruction_count.store(0, Ordering::SeqCst);
        self.instruction_limit.store(limit, Ordering::SeqCst);
        self.deadline_ns
            .store(self.now_ns().saturating_add(timeout_ns), Ordering::SeqCst);
        self.timeout_ms.store(
            timeout.as_millis().min(u64::MAX as u128) as u64,
            Ordering::SeqCst,
        );
        self.reason.store(REASON_NONE, Ordering::SeqCst);
        self.active_gen.store(gen, Ordering::SeqCst);
    }

    fn finish(&self) {
        self.active_gen.store(0, Ordering::SeqCst);
    }
}

struct WorkerInit {
    hooks: HashSet<String>,
    exec: Arc<ExecState>,
}

enum JobReply {
    Async(tokio::sync::oneshot::Sender<PluginResult<JsonValue>>),
    Sync(SyncSender<PluginResult<JsonValue>>),
}

impl JobReply {
    fn send(self, result: PluginResult<JsonValue>) {
        match self {
            JobReply::Async(tx) => {
                let _ = tx.send(result);
            }
            JobReply::Sync(tx) => {
                let _ = tx.send(result);
            }
        }
    }
}

struct Job {
    hook: String,
    args: Vec<JsonValue>,
    timeout: Duration,
    instruction_limit: u64,
    gen: u64,
    reply: JobReply,
}

fn trip(exec: &ExecState, reason: u8, message: &str) -> mlua::Error {
    let _ = exec
        .reason
        .compare_exchange(REASON_NONE, reason, Ordering::SeqCst, Ordering::SeqCst);
    mlua::Error::RuntimeError(message.to_string())
}

fn limit_error(exec: &ExecState) -> mlua::Error {
    match exec.reason.load(Ordering::SeqCst) {
        REASON_INSTRUCTIONS => {
            mlua::Error::RuntimeError("plugin instruction limit exceeded".into())
        }
        REASON_TIMEOUT | REASON_CANCELLED => {
            mlua::Error::RuntimeError("plugin execution timed out".into())
        }
        REASON_MEMORY => mlua::Error::RuntimeError("plugin memory limit exceeded".into()),
        _ => mlua::Error::RuntimeError("plugin execution stopped".into()),
    }
}

fn make_hook(exec: Arc<ExecState>) -> impl Fn(&Lua, &Debug) -> mlua::Result<VmState> + 'static {
    move |_lua, _debug| {
        let count = exec
            .instruction_count
            .fetch_add(INSTRUCTION_STEP as u64, Ordering::Relaxed)
            + INSTRUCTION_STEP as u64;
        let active = exec.active_gen.load(Ordering::Relaxed);
        if active != 0 && exec.cancel_gen.load(Ordering::Relaxed) == active {
            return Err(trip(&exec, REASON_CANCELLED, "plugin execution cancelled"));
        }
        if count > exec.instruction_limit.load(Ordering::Relaxed) {
            return Err(trip(
                &exec,
                REASON_INSTRUCTIONS,
                "plugin instruction limit exceeded",
            ));
        }
        if exec.now_ns() >= exec.deadline_ns.load(Ordering::Relaxed) {
            return Err(trip(&exec, REASON_TIMEOUT, "plugin execution timed out"));
        }
        Ok(VmState::Continue)
    }
}

/// Create a sandboxed Lua 5.4 state.
fn create_sandbox(
    dir: &Path,
    plugin_id: &str,
    logs: LogBuffer,
) -> mlua::Result<(Lua, Arc<ExecState>)> {
    let libs = StdLib::COROUTINE | StdLib::TABLE | StdLib::STRING | StdLib::UTF8 | StdLib::MATH;
    let lua = Lua::new_with(libs, LuaOptions::default())?;
    lua.set_memory_limit(MEMORY_LIMIT_BYTES)?;
    let exec = Arc::new(ExecState::new());
    lua.set_hook(
        HookTriggers::new().every_nth_instruction(INSTRUCTION_STEP),
        make_hook(exec.clone()),
    )?;

    let globals = lua.globals();
    for name in [
        "io",
        "os",
        "package",
        "debug",
        "load",
        "loadstring",
        "loadfile",
        "dofile",
        "module",
        "collectgarbage",
        "warn",
        "arg",
        "require",
    ] {
        globals.set(name, Value::Nil)?;
    }
    if let Ok(string_lib) = globals.get::<Table>("string") {
        string_lib.set("dump", Value::Nil)?;
    }

    let json_table = lua.create_table()?;
    json_table.set("encode", lua.create_function(json_encode)?)?;
    json_table.set("decode", lua.create_function(json_decode)?)?;
    globals.set("json", json_table)?;

    let log_table = lua.create_table()?;
    log_table.set(
        "info",
        make_log_fn(&lua, "info", plugin_id, logs.clone(), " ")?,
    )?;
    log_table.set(
        "warn",
        make_log_fn(&lua, "warn", plugin_id, logs.clone(), " ")?,
    )?;
    log_table.set(
        "error",
        make_log_fn(&lua, "error", plugin_id, logs.clone(), " ")?,
    )?;
    globals.set("log", log_table)?;
    globals.set(
        "print",
        make_log_fn(&lua, "info", plugin_id, logs.clone(), "\t")?,
    )?;

    globals.set("require", build_require(&lua, dir)?)?;
    install_sandbox_wrappers(&lua, &exec)?;
    Ok((lua, exec))
}

fn serde_serialize_options() -> SerializeOptions {
    SerializeOptions::new()
        .set_array_metatable(true)
        .serialize_none_to_null(false)
        .serialize_unit_to_null(false)
}

// ---------------------------------------------------------------------------
// json / log
// ---------------------------------------------------------------------------

fn json_encode(lua: &Lua, args: MultiValue) -> mlua::Result<String> {
    let mut iter = args.into_iter();
    let value = iter.next().unwrap_or(Value::Nil);
    let pretty = matches!(iter.next(), Some(Value::Boolean(true)));
    if matches!(value, Value::Nil) {
        return Ok("null".to_string());
    }
    check_lua_value(lua, &value, MAX_JSON_DEPTH, MAX_JSON_NODES)
        .map_err(|e| mlua::Error::RuntimeError(format!("json.encode: {e}")))?;
    let json: JsonValue = lua
        .from_value(value)
        .map_err(|e| mlua::Error::RuntimeError(format!("json.encode: {e}")))?;
    let encoded = if pretty {
        serde_json::to_string_pretty(&json)
    } else {
        serde_json::to_string(&json)
    }
    .map_err(|e| mlua::Error::RuntimeError(format!("json.encode: {e}")))?;
    Ok(encoded)
}

fn json_decode(lua: &Lua, text: mlua::String) -> mlua::Result<Value> {
    let s = text
        .to_str()
        .map_err(|e| mlua::Error::RuntimeError(format!("json.decode: {e}")))?;
    let json: JsonValue = serde_json::from_str(&s)
        .map_err(|e| mlua::Error::RuntimeError(format!("json.decode: {e}")))?;
    lua.to_value_with(&json, serde_serialize_options())
        .map_err(|e| mlua::Error::RuntimeError(format!("json.decode: {e}")))
}

fn make_log_fn(
    lua: &Lua,
    level: &'static str,
    plugin_id: &str,
    logs: LogBuffer,
    separator: &'static str,
) -> mlua::Result<Function> {
    let plugin_id = plugin_id.to_string();
    lua.create_function(move |lua, args: MultiValue| -> mlua::Result<()> {
        let parts: Vec<String> = args
            .into_iter()
            .map(|value| log_value_to_string(lua, value))
            .collect();
        let mut message = parts.join(separator);
        if message.chars().count() > MAX_LOG_CHARS {
            message = message.chars().take(MAX_LOG_CHARS).collect();
        }
        let entry = PluginLogEntry {
            ts: Utc::now().timestamp_millis(),
            level: level.to_string(),
            message: message.clone(),
        };
        if let Ok(mut buffer) = logs.lock() {
            while buffer.len() >= MAX_LOG_ENTRIES {
                buffer.pop_front();
            }
            buffer.push_back(entry);
        }
        match level {
            "warn" => tracing::warn!(plugin = %plugin_id, "{}", message),
            "error" => tracing::error!(plugin = %plugin_id, "{}", message),
            _ => tracing::info!(plugin = %plugin_id, "{}", message),
        }
        Ok(())
    })
}

fn log_value_to_string(lua: &Lua, value: Value) -> String {
    match value {
        Value::String(s) => s
            .to_str()
            .map(|b| b.to_string())
            .unwrap_or_else(|_| "<non-utf8 string>".to_string()),
        Value::Nil => "null".to_string(),
        other => {
            let type_name = other.type_name();
            match lua_value_to_json(lua, other) {
                Ok(json) => {
                    serde_json::to_string(&json).unwrap_or_else(|_| format!("<{type_name}>"))
                }
                Err(_) => format!("<{type_name}>"),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// restricted require
// ---------------------------------------------------------------------------

fn require_error(message: impl Into<String>) -> mlua::Error {
    mlua::Error::RuntimeError(format!("require: {}", message.into()))
}

/// Normalize a `require` argument (`"lib.helper"` or `"lib/helper"`) into a
/// validated relative module stem (without the `.lua` extension).
fn normalize_require_name(name: &str) -> Result<String, String> {
    if name.is_empty() {
        return Err("module name must not be empty".into());
    }
    if name.len() > 256 {
        return Err("module name is too long".into());
    }
    if name.starts_with('/') {
        return Err(format!("module \"{name}\": absolute paths are not allowed"));
    }
    if name.contains('\\') {
        return Err(format!("module \"{name}\": backslashes are not allowed"));
    }
    if name.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(format!(
            "module \"{name}\": control characters are not allowed"
        ));
    }
    let stem = name.strip_suffix(".lua").unwrap_or(name);
    let mut segments: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in stem.chars() {
        if ch == '.' || ch == '/' {
            if current.is_empty() {
                return Err(format!("invalid module name \"{name}\""));
            }
            segments.push(std::mem::take(&mut current));
        } else {
            current.push(ch);
        }
    }
    if current.is_empty() || segments.is_empty() {
        return Err(format!("invalid module name \"{name}\""));
    }
    segments.push(current);
    for segment in &segments {
        if segment == "." || segment == ".." || segment.starts_with('.') {
            return Err(format!("invalid module name \"{name}\""));
        }
        if !segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(format!(
                "module \"{name}\" may only contain letters, digits, '-', '_' and '.' or '/' separators"
            ));
        }
    }
    Ok(segments.join("/"))
}

/// Resolve and read a required module inside the canonical plugin directory,
/// refusing symlinks and any path that escapes the directory.
fn read_required_module(dir_canon: &Path, rel_path: &str) -> Result<String, String> {
    let mut current = dir_canon.to_path_buf();
    let segments: Vec<&str> = rel_path.split('/').collect();
    for (index, segment) in segments.iter().enumerate() {
        current.push(segment);
        let meta = fs::symlink_metadata(&current)
            .map_err(|_| format!("module \"{rel_path}\" not found"))?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "module \"{rel_path}\" resolves through a symlink, which is not allowed"
            ));
        }
        let is_last = index + 1 == segments.len();
        if is_last {
            if !meta.is_file() {
                return Err(format!("module \"{rel_path}\" not found"));
            }
        } else if !meta.is_dir() {
            return Err(format!("module \"{rel_path}\" not found"));
        }
    }
    let canon = current
        .canonicalize()
        .map_err(|_| format!("module \"{rel_path}\" not found"))?;
    if !canon.starts_with(dir_canon) {
        return Err(format!(
            "module \"{rel_path}\" escapes the plugin directory"
        ));
    }
    let meta = fs::metadata(&canon).map_err(|e| format!("module \"{rel_path}\": {e}"))?;
    if meta.len() as usize > MAX_FILE_BYTES {
        return Err(format!("module \"{rel_path}\" is too large"));
    }
    fs::read_to_string(&canon).map_err(|e| format!("failed to read module \"{rel_path}\": {e}"))
}

fn build_require(lua: &Lua, dir: &Path) -> mlua::Result<Function> {
    let dir_canon = dir.to_path_buf();
    let cache: Rc<RefCell<HashMap<String, Value>>> = Rc::new(RefCell::new(HashMap::new()));
    lua.create_function(move |lua, name: mlua::String| -> mlua::Result<Value> {
        let raw = name
            .to_str()
            .map_err(|_| require_error("module name must be valid UTF-8"))?
            .to_string();
        let stem = normalize_require_name(&raw).map_err(require_error)?;
        let rel_path = format!("{stem}.lua");
        let cached = cache.borrow().get(&rel_path).cloned();
        if let Some(value) = cached {
            return Ok(value);
        }
        let source = read_required_module(&dir_canon, &rel_path).map_err(require_error)?;
        // Sentinel while the module runs: circular requires observe `true`,
        // matching standard Lua semantics.
        cache
            .borrow_mut()
            .insert(rel_path.clone(), Value::Boolean(true));
        let result: mlua::Result<Value> = lua
            .load(&source)
            .set_name(format!("@{rel_path}"))
            .eval::<Value>();
        let value = match result {
            Ok(Value::Nil) => Value::Boolean(true),
            Ok(value) => value,
            Err(e) => {
                cache.borrow_mut().remove(&rel_path);
                return Err(e);
            }
        };
        cache.borrow_mut().insert(rel_path, value.clone());
        Ok(value)
    })
}

// ---------------------------------------------------------------------------
// sandbox wrappers (pcall/xpcall/coroutine)
// ---------------------------------------------------------------------------

fn check_pcall_result(exec: &ExecState, result: &MultiValue) -> mlua::Result<()> {
    if exec.reason.load(Ordering::SeqCst) != REASON_NONE {
        return Err(limit_error(exec));
    }
    if let Some(Value::Boolean(false)) = result.get(0) {
        if let Some(Value::String(message)) = result.get(1) {
            if let Ok(text) = message.to_str() {
                let lower = text.to_ascii_lowercase();
                if lower.contains("not enough memory") || lower.contains("memory allocation") {
                    let _ = exec.reason.compare_exchange(
                        REASON_NONE,
                        REASON_MEMORY,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                    return Err(limit_error(exec));
                }
            }
        }
    }
    Ok(())
}

fn install_sandbox_wrappers(lua: &Lua, exec: &Arc<ExecState>) -> mlua::Result<()> {
    let globals = lua.globals();

    // pcall / xpcall: once a resource limit has tripped, re-raise from Rust so
    // Lua code cannot catch the abort and spin forever.
    for name in ["pcall", "xpcall"] {
        let original: Function = globals.get(name)?;
        let exec_wrap = exec.clone();
        let wrapped =
            lua.create_function(move |_lua, args: MultiValue| -> mlua::Result<MultiValue> {
                let result = original.call::<MultiValue>(args)?;
                check_pcall_result(&exec_wrap, &result)?;
                Ok(result)
            })?;
        globals.set(name, wrapped)?;
    }

    let coroutine: Table = globals.get("coroutine")?;
    let orig_create: Function = coroutine.get("create")?;
    let orig_resume: Function = coroutine.get("resume")?;

    let exec_create = exec.clone();
    let create_fn = lua.create_function(move |_lua, func: Function| -> mlua::Result<Value> {
        let thread_value: Value = orig_create.call(func)?;
        if let Value::Thread(thread) = &thread_value {
            thread.set_hook(
                HookTriggers::new().every_nth_instruction(INSTRUCTION_STEP),
                make_hook(exec_create.clone()),
            )?;
        }
        Ok(thread_value)
    })?;
    coroutine.set("create", create_fn)?;

    let exec_resume = exec.clone();
    let resume_fn =
        lua.create_function(move |_lua, args: MultiValue| -> mlua::Result<MultiValue> {
            let result = orig_resume.call::<MultiValue>(args)?;
            check_pcall_result(&exec_resume, &result)?;
            Ok(result)
        })?;
    coroutine.set("resume", resume_fn)?;

    // Rebuild coroutine.wrap on top of the wrapped create/resume so its
    // coroutine also carries the instruction-count / deadline hook.
    lua.load(
        r#"
coroutine.wrap = function(f)
  local co = coroutine.create(f)
  return function(...)
    local r = table.pack(coroutine.resume(co, ...))
    if not r[1] then error(r[2], 2) end
    return table.unpack(r, 2, r.n)
  end
end
"#,
    )
    .set_name("@<sandbox>")
    .exec()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Lua value -> JSON conversion
// ---------------------------------------------------------------------------

fn check_lua_value(
    lua: &Lua,
    root: &Value,
    max_depth: usize,
    max_nodes: usize,
) -> Result<(), String> {
    let array_meta = lua.array_metatable().to_pointer();
    let mut stack: Vec<(Value, usize)> = vec![(root.clone(), 1)];
    let mut visited: HashSet<*const c_void> = HashSet::new();
    let mut nodes = 0usize;
    while let Some((value, depth)) = stack.pop() {
        nodes += 1;
        if nodes > max_nodes {
            return Err(format!("value has too many entries (max {max_nodes})"));
        }
        match value {
            Value::Table(table) => {
                if depth > max_depth {
                    return Err(format!(
                        "value is nested too deeply (max depth {max_depth})"
                    ));
                }
                if !visited.insert(table.to_pointer()) {
                    continue;
                }
                let mut pairs: Vec<(Value, Value)> = Vec::new();
                table
                    .for_each::<Value, Value>(|key, val| {
                        pairs.push((key, val));
                        Ok(())
                    })
                    .map_err(|e| format!("failed to inspect table: {e}"))?;
                let is_array_meta = table
                    .metatable()
                    .map(|mt| mt.to_pointer() == array_meta)
                    .unwrap_or(false);
                let mut string_keys = 0usize;
                let mut int_keys = 0usize;
                let mut max_index = 0i64;
                for (key, val) in pairs {
                    match &key {
                        Value::String(s) => {
                            if s.to_str().is_err() {
                                return Err("table has a non-UTF-8 string key".to_string());
                            }
                            string_keys += 1;
                        }
                        Value::Integer(i) if *i >= 1 => {
                            int_keys += 1;
                            if *i > max_index {
                                max_index = *i;
                            }
                        }
                        other => {
                            return Err(format!(
                                "table key of type {} is not a string or positive integer",
                                other.type_name()
                            ));
                        }
                    }
                    stack.push((val, depth + 1));
                }
                if string_keys > 0 && int_keys > 0 {
                    return Err("table mixes array and object keys".to_string());
                }
                if int_keys > 0 && max_index != int_keys as i64 {
                    return Err("table has a sparse array part".to_string());
                }
                if is_array_meta && string_keys > 0 {
                    return Err("table has object keys but is marked as a JSON array".to_string());
                }
            }
            Value::Function(_)
            | Value::Thread(_)
            | Value::UserData(_)
            | Value::LightUserData(_)
            | Value::Error(_) => {
                return Err(format!("unsupported Lua {} value", value.type_name()));
            }
            _ => {}
        }
    }
    Ok(())
}

fn lua_value_to_json(lua: &Lua, value: Value) -> PluginResult<JsonValue> {
    if matches!(value, Value::Nil) {
        return Ok(JsonValue::Null);
    }
    check_lua_value(lua, &value, MAX_JSON_DEPTH, MAX_JSON_NODES).map_err(|msg| {
        PluginError::new(
            PluginErrorCode::InvalidOutput,
            format!("plugin returned invalid output: {msg}"),
        )
    })?;
    let json: JsonValue = lua.from_value(value).map_err(|e| {
        PluginError::new(
            PluginErrorCode::InvalidOutput,
            format!("plugin returned a value that cannot be converted to JSON: {e}"),
        )
    })?;
    let size = serde_json::to_string(&json).map(|s| s.len()).map_err(|e| {
        PluginError::new(
            PluginErrorCode::InvalidOutput,
            format!("plugin returned an unserializable value: {e}"),
        )
    })?;
    if size > MAX_RETURN_BYTES {
        return Err(PluginError::new(
            PluginErrorCode::InvalidOutput,
            format!("plugin return value is too large ({size} bytes, max {MAX_RETURN_BYTES})"),
        ));
    }
    Ok(json)
}

// ---------------------------------------------------------------------------
// error classification
// ---------------------------------------------------------------------------

fn error_code(err: &mlua::Error) -> PluginErrorCode {
    match err {
        mlua::Error::SyntaxError { .. } => PluginErrorCode::LuaSyntax,
        mlua::Error::MemoryError(_) => PluginErrorCode::ResourceLimit,
        mlua::Error::CallbackError { cause, .. } => error_code(cause),
        mlua::Error::WithContext { cause, .. } => error_code(cause),
        other => {
            let message = other.to_string().to_ascii_lowercase();
            if message.contains("not enough memory") || message.contains("memory allocation") {
                PluginErrorCode::ResourceLimit
            } else {
                PluginErrorCode::LuaRuntime
            }
        }
    }
}

fn classify_lua_error(exec: &ExecState, err: mlua::Error) -> PluginError {
    match exec.reason.load(Ordering::SeqCst) {
        REASON_INSTRUCTIONS => {
            return PluginError::new(
                PluginErrorCode::ResourceLimit,
                format!(
                    "plugin exceeded the instruction limit ({} instructions)",
                    exec.instruction_limit.load(Ordering::SeqCst)
                ),
            );
        }
        REASON_TIMEOUT | REASON_CANCELLED => {
            return PluginError::new(
                PluginErrorCode::Timeout,
                format!(
                    "plugin execution timed out after {} ms",
                    exec.timeout_ms.load(Ordering::SeqCst)
                ),
            );
        }
        REASON_MEMORY => {
            return PluginError::new(
                PluginErrorCode::ResourceLimit,
                format!("plugin exceeded the memory limit ({MEMORY_LIMIT_BYTES} bytes)"),
            );
        }
        _ => {}
    }
    let code = error_code(&err);
    PluginError::new(code, err.to_string())
}

// ---------------------------------------------------------------------------
// worker thread and PluginHost
// ---------------------------------------------------------------------------

fn snapshot_function_globals(lua: &Lua) -> mlua::Result<HashSet<String>> {
    let mut names = HashSet::new();
    lua.globals().for_each::<Value, Value>(|key, value| {
        if let (Value::String(name), Value::Function(_)) = (&key, &value) {
            if let Ok(name) = name.to_str() {
                names.insert(name.to_string());
            }
        }
        Ok(())
    })?;
    Ok(names)
}

fn install_returned_hooks(lua: &Lua, table: &Table) -> mlua::Result<()> {
    let mut entries: Vec<(String, Function)> = Vec::new();
    table.for_each::<Value, Value>(|key, value| {
        if let (Value::String(name), Value::Function(func)) = (&key, &value) {
            if let Ok(name) = name.to_str() {
                entries.push((name.to_string(), func.clone()));
            }
        }
        Ok(())
    })?;
    let globals = lua.globals();
    for (name, func) in entries {
        globals.set(name, func)?;
    }
    Ok(())
}

fn execute_hook(
    lua: &Lua,
    exec: &ExecState,
    hook: &str,
    args: &[JsonValue],
) -> PluginResult<JsonValue> {
    let globals = lua.globals();
    let func = match globals.get::<Value>(hook) {
        Ok(Value::Function(func)) => func,
        Ok(Value::Nil) => {
            return Err(PluginError::new(
                PluginErrorCode::MissingHook,
                format!("hook \"{hook}\" is not defined"),
            ));
        }
        Ok(other) => {
            return Err(PluginError::new(
                PluginErrorCode::LuaRuntime,
                format!("hook \"{hook}\" is a {}, not a function", other.type_name()),
            ));
        }
        Err(err) => return Err(classify_lua_error(exec, err)),
    };
    let mut lua_args = MultiValue::new();
    for arg in args {
        let value = lua
            .to_value_with(arg, serde_serialize_options())
            .map_err(|e| {
                PluginError::new(
                    PluginErrorCode::LuaRuntime,
                    format!("failed to convert argument for hook \"{hook}\": {e}"),
                )
            })?;
        lua_args.push_back(value);
    }
    let returned = func
        .call::<Value>(lua_args)
        .map_err(|err| classify_lua_error(exec, err))?;
    lua_value_to_json(lua, returned)
}

fn run_job(lua: &Lua, exec: &ExecState, job: Job) {
    exec.begin(job.gen, job.timeout, job.instruction_limit);
    let result = execute_hook(lua, exec, &job.hook, &job.args);
    exec.finish();
    job.reply.send(result);
}

fn worker_main(
    dir: PathBuf,
    manifest: PluginManifest,
    entry_source: String,
    logs: LogBuffer,
    rx: mpsc::Receiver<Job>,
    init_tx: SyncSender<PluginResult<WorkerInit>>,
) {
    let (lua, exec) = match create_sandbox(&dir, &manifest.id, logs) {
        Ok(pair) => pair,
        Err(err) => {
            let _ = init_tx.send(Err(PluginError::new(
                PluginErrorCode::LuaRuntime,
                format!("failed to initialize Lua sandbox: {err}"),
            )));
            return;
        }
    };

    exec.begin(0, LOAD_TIMEOUT, DEFAULT_INSTRUCTION_LIMIT);
    let baseline = match snapshot_function_globals(&lua) {
        Ok(names) => names,
        Err(err) => {
            let err = classify_lua_error(&exec, err);
            exec.finish();
            let _ = init_tx.send(Err(err));
            return;
        }
    };
    let load_result = lua
        .load(&entry_source)
        .set_name(format!("@{}", manifest.entry))
        .eval::<Value>();
    let hooks_result: mlua::Result<HashSet<String>> = match load_result {
        Ok(value) => (|| {
            if let Value::Table(table) = value {
                install_returned_hooks(&lua, &table)?;
            }
            let all = snapshot_function_globals(&lua)?;
            Ok(all
                .into_iter()
                .filter(|name| !baseline.contains(name))
                .collect())
        })(),
        Err(err) => Err(err),
    };
    let hooks = match hooks_result {
        Ok(hooks) => hooks,
        Err(err) => {
            let err = classify_lua_error(&exec, err);
            exec.finish();
            let _ = init_tx.send(Err(err));
            return;
        }
    };
    exec.finish();

    if init_tx
        .send(Ok(WorkerInit {
            hooks,
            exec: exec.clone(),
        }))
        .is_err()
    {
        return;
    }
    while let Ok(job) = rx.recv() {
        run_job(&lua, &exec, job);
    }
}

/// A loaded plugin Lua sandbox. Each `PluginHost` owns one dedicated worker
/// thread holding the `mlua::Lua` state; all calls are serialized through the
/// worker's job queue.
pub struct PluginHost {
    manifest: PluginManifest,
    dir: PathBuf,
    hooks: HashSet<String>,
    tx: Mutex<mpsc::Sender<Job>>,
    exec: Arc<ExecState>,
    logs: LogBuffer,
    next_gen: AtomicU64,
}

impl PluginHost {
    /// Validate the plugin directory and files (rejecting symlinks), load the
    /// entry chunk (supporting both `return { hooks }` tables and global
    /// functions) and record the available hooks.
    pub fn load_dir(dir: &Path, manifest: &PluginManifest) -> PluginResult<Arc<PluginHost>> {
        Self::load_dir_with_sink(dir, manifest, Arc::new(Mutex::new(VecDeque::new())))
    }

    pub(crate) fn load_dir_with_sink(
        dir: &Path,
        manifest: &PluginManifest,
        logs: LogBuffer,
    ) -> PluginResult<Arc<PluginHost>> {
        let meta = fs::symlink_metadata(dir).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                PluginError::new(
                    PluginErrorCode::InvalidFile,
                    format!("plugin directory does not exist: {}", dir.display()),
                )
            } else {
                PluginError::io(
                    format!("failed to inspect plugin directory {}", dir.display()),
                    e,
                )
            }
        })?;
        if meta.file_type().is_symlink() {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                "plugin directory must not be a symlink",
            ));
        }
        if !meta.is_dir() {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                "plugin path is not a directory",
            ));
        }
        let canon = dir
            .canonicalize()
            .map_err(|e| PluginError::io(format!("failed to resolve {}", dir.display()), e))?;
        let scanned = scan_plugin_dir(&canon)?;
        if !scanned.iter().any(|(rel, _)| rel == &manifest.entry) {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                format!(
                    "entry file \"{}\" not found in plugin directory",
                    manifest.entry
                ),
            ));
        }
        let source = read_text_file(&canon, &manifest.entry)?;

        let (job_tx, job_rx) = mpsc::channel::<Job>();
        let (init_tx, init_rx) = mpsc::sync_channel::<PluginResult<WorkerInit>>(1);
        let thread_dir = canon.clone();
        let thread_manifest = manifest.clone();
        let thread_logs = logs.clone();
        thread::Builder::new()
            .name(format!("plugin-{}", manifest.id))
            .spawn(move || {
                worker_main(
                    thread_dir,
                    thread_manifest,
                    source,
                    thread_logs,
                    job_rx,
                    init_tx,
                );
            })
            .map_err(|e| PluginError::io("failed to spawn plugin worker thread", e))?;
        let init = init_rx.recv().map_err(|_| {
            PluginError::new(
                PluginErrorCode::LuaRuntime,
                "plugin worker thread exited during load",
            )
        })??;
        Ok(Arc::new(PluginHost {
            manifest: manifest.clone(),
            dir: canon,
            hooks: init.hooks,
            tx: Mutex::new(job_tx),
            exec: init.exec,
            logs,
            next_gen: AtomicU64::new(1),
        }))
    }

    pub fn manifest(&self) -> &PluginManifest {
        &self.manifest
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn has_hook(&self, name: &str) -> bool {
        self.hooks.contains(name)
    }

    /// Snapshot of the log ring buffer written by this host.
    pub fn logs(&self) -> Vec<PluginLogEntry> {
        self.logs
            .lock()
            .map(|buffer| buffer.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Call a Lua hook with the default 5 s timeout and 20M instruction limit.
    pub async fn call(&self, hook: &str, args: Vec<JsonValue>) -> PluginResult<JsonValue> {
        self.call_with_timeout(hook, args, DEFAULT_TIMEOUT).await
    }

    /// Call a Lua hook with a custom wall-clock timeout (instruction limit
    /// stays at the default 20M).
    pub async fn call_with_timeout(
        &self,
        hook: &str,
        args: Vec<JsonValue>,
        timeout: Duration,
    ) -> PluginResult<JsonValue> {
        self.call_with_limits(hook, args, timeout, DEFAULT_INSTRUCTION_LIMIT)
            .await
    }

    pub(crate) async fn call_with_limits(
        &self,
        hook: &str,
        args: Vec<JsonValue>,
        timeout: Duration,
        instruction_limit: u64,
    ) -> PluginResult<JsonValue> {
        self.check_hook(hook)?;
        let gen = self.next_gen.fetch_add(1, Ordering::Relaxed);
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        let job = Job {
            hook: hook.to_string(),
            args,
            timeout,
            instruction_limit,
            gen,
            reply: JobReply::Async(reply_tx),
        };
        self.enqueue(job)?;
        match tokio::time::timeout(timeout, reply_rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(worker_stopped()),
            Err(_) => {
                self.exec.cancel_gen.store(gen, Ordering::SeqCst);
                Err(timeout_error(hook, timeout))
            }
        }
    }

    /// Synchronous variant used by `PluginRegistry::test_offline` so a sync
    /// API never needs to block on an async runtime.
    pub(crate) fn call_sync(
        &self,
        hook: &str,
        args: Vec<JsonValue>,
        timeout: Duration,
    ) -> PluginResult<JsonValue> {
        self.check_hook(hook)?;
        let gen = self.next_gen.fetch_add(1, Ordering::Relaxed);
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let job = Job {
            hook: hook.to_string(),
            args,
            timeout,
            instruction_limit: DEFAULT_INSTRUCTION_LIMIT,
            gen,
            reply: JobReply::Sync(reply_tx),
        };
        self.enqueue(job)?;
        match reply_rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.exec.cancel_gen.store(gen, Ordering::SeqCst);
                Err(timeout_error(hook, timeout))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(worker_stopped()),
        }
    }

    fn check_hook(&self, hook: &str) -> PluginResult<()> {
        if self.hooks.contains(hook) {
            Ok(())
        } else {
            Err(PluginError::new(
                PluginErrorCode::MissingHook,
                format!(
                    "plugin \"{}\" does not define hook \"{hook}\"",
                    self.manifest.id
                ),
            ))
        }
    }

    fn enqueue(&self, job: Job) -> PluginResult<()> {
        let sender = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        sender.send(job).map_err(|_| worker_stopped())
    }
}

fn worker_stopped() -> PluginError {
    PluginError::new(
        PluginErrorCode::LuaRuntime,
        "plugin worker thread is not running",
    )
}

fn timeout_error(hook: &str, timeout: Duration) -> PluginError {
    PluginError::new(
        PluginErrorCode::Timeout,
        format!(
            "plugin hook \"{hook}\" timed out after {} ms",
            timeout.as_millis()
        ),
    )
}

/// Required hooks for the manifest's kind/capabilities that are missing from
/// the loaded host (empty when the plugin satisfies its contract).
pub(crate) fn missing_hooks(manifest: &PluginManifest, host: &PluginHost) -> Vec<String> {
    let mut missing = Vec::new();
    if manifest.kind != "provider" {
        return missing;
    }
    if manifest.has_capability("provider.chat") {
        if !host.has_hook("chat_build_request") {
            missing.push(
                "missing required hook \"chat_build_request\" (required by capability \"provider.chat\")"
                    .to_string(),
            );
        }
        if !host.has_hook("chat_parse_event") && !host.has_hook("chat_parse_response") {
            missing.push(
                "missing required hook: capability \"provider.chat\" requires \"chat_parse_event\" or \"chat_parse_response\""
                    .to_string(),
            );
        }
    }
    if manifest.has_capability("provider.models") {
        if !host.has_hook("models_list") {
            missing.push(
                "missing required hook \"models_list\" (required by capability \"provider.models\")"
                    .to_string(),
            );
        }
        if !host.has_hook("models_parse") {
            missing.push(
                "missing required hook \"models_parse\" (required by capability \"provider.models\")"
                    .to_string(),
            );
        }
    }
    missing
}
