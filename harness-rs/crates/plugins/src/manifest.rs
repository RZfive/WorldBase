use crate::files::validate_relative_path;
use crate::is_valid_plugin_id;
use crate::{PluginError, PluginErrorCode, PluginResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const SUPPORTED_KIND_PROVIDER: &str = "provider";
pub const CAPABILITY_PROVIDER_CHAT: &str = "provider.chat";
pub const CAPABILITY_PROVIDER_MODELS: &str = "provider.models";
pub const DEFAULT_ENTRY: &str = "main.lua";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub kind: String,
    pub capabilities: Vec<String>,
    pub lua_api_version: u32,
    pub entry: String,
    pub config_schema: Option<Value>,
}

impl PluginManifest {
    /// Parse and validate a manifest from raw `plugin.json` JSON. All
    /// validation failures use `PluginErrorCode::InvalidManifest` with a
    /// message naming the offending field.
    pub fn from_value(value: &Value) -> PluginResult<Self> {
        let obj = value
            .as_object()
            .ok_or_else(|| invalid_manifest("manifest must be a JSON object"))?;

        let schema_version = match obj.get("schemaVersion") {
            Some(v) => expect_u32(v)
                .ok_or_else(|| invalid_manifest("schemaVersion must be the integer 1"))?,
            None => return Err(invalid_manifest("schemaVersion is required")),
        };
        if schema_version != 1 {
            return Err(invalid_manifest(format!(
                "schemaVersion {schema_version} is not supported (expected 1)"
            )));
        }

        let id = require_str(obj, "id")?;
        if !is_valid_plugin_id(id) {
            return Err(invalid_manifest(format!(
                "id \"{id}\" is invalid: must match ^[a-z][a-z0-9-]{{1,40}}$"
            )));
        }

        let name = require_str(obj, "name")?;
        if name.trim().is_empty() {
            return Err(invalid_manifest("name must not be empty"));
        }

        let version = require_str(obj, "version")?;
        if version.is_empty() || version.chars().any(char::is_whitespace) {
            return Err(invalid_manifest(
                "version must be non-empty and must not contain whitespace",
            ));
        }

        let description = require_str(obj, "description")?;

        let kind = require_str(obj, "kind")?;
        if kind != SUPPORTED_KIND_PROVIDER {
            return Err(invalid_manifest(format!(
                "unsupported kind \"{kind}\": v1 only supports \"provider\""
            )));
        }

        let capabilities_value = obj
            .get("capabilities")
            .ok_or_else(|| invalid_manifest("capabilities is required"))?;
        let capabilities_array = capabilities_value
            .as_array()
            .ok_or_else(|| invalid_manifest("capabilities must be an array of strings"))?;
        if capabilities_array.is_empty() {
            return Err(invalid_manifest("capabilities must not be empty"));
        }
        let mut capabilities = Vec::with_capacity(capabilities_array.len());
        for (i, item) in capabilities_array.iter().enumerate() {
            let cap = item
                .as_str()
                .ok_or_else(|| invalid_manifest(format!("capabilities[{i}] must be a string")))?;
            if cap.trim().is_empty() {
                return Err(invalid_manifest(format!(
                    "capabilities[{i}] must not be empty"
                )));
            }
            capabilities.push(cap.to_string());
        }
        let has_known_capability = capabilities
            .iter()
            .any(|c| c == CAPABILITY_PROVIDER_CHAT || c == CAPABILITY_PROVIDER_MODELS);
        if kind == SUPPORTED_KIND_PROVIDER && !has_known_capability {
            return Err(invalid_manifest(format!(
                "kind \"provider\" requires at least one known capability (\"{CAPABILITY_PROVIDER_CHAT}\" or \"{CAPABILITY_PROVIDER_MODELS}\")"
            )));
        }

        let lua_api_version = match obj.get("luaApiVersion") {
            Some(v) => expect_u32(v)
                .ok_or_else(|| invalid_manifest("luaApiVersion must be the integer 1"))?,
            None => return Err(invalid_manifest("luaApiVersion is required")),
        };
        if lua_api_version != 1 {
            return Err(invalid_manifest(format!(
                "luaApiVersion {lua_api_version} is not supported (expected 1)"
            )));
        }

        let entry = match obj.get("entry") {
            None | Some(Value::Null) => DEFAULT_ENTRY.to_string(),
            Some(Value::String(s)) => s.clone(),
            Some(_) => return Err(invalid_manifest("entry must be a string")),
        };
        validate_relative_path(&entry)
            .map_err(|e| invalid_manifest(format!("entry \"{entry}\" is invalid: {e}")))?;
        if !entry.ends_with(".lua")
            || entry
                .rsplit('/')
                .next()
                .map(|n| n == ".lua")
                .unwrap_or(true)
        {
            return Err(invalid_manifest(format!(
                "entry \"{entry}\" must be a .lua file"
            )));
        }

        let config_schema = match obj.get("configSchema") {
            None | Some(Value::Null) => None,
            Some(schema) => {
                parse_config_schema(schema)
                    .map_err(|e| invalid_manifest(format!("configSchema: {e}")))?;
                Some(schema.clone())
            }
        };

        Ok(Self {
            schema_version,
            id: id.to_string(),
            name: name.to_string(),
            version: version.to_string(),
            description: description.to_string(),
            kind: kind.to_string(),
            capabilities,
            lua_api_version,
            entry,
            config_schema,
        })
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    pub fn has_capability(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|c| c == capability)
    }
}

fn invalid_manifest(message: impl Into<String>) -> PluginError {
    PluginError::new(PluginErrorCode::InvalidManifest, message)
}

fn require_str<'a>(obj: &'a Map<String, Value>, field: &str) -> PluginResult<&'a str> {
    match obj.get(field) {
        Some(Value::String(s)) => Ok(s),
        Some(_) => Err(invalid_manifest(format!("{field} must be a string"))),
        None => Err(invalid_manifest(format!("{field} is required"))),
    }
}

fn expect_u32(value: &Value) -> Option<u32> {
    let n = value.as_number()?;
    if let Some(i) = n.as_i64() {
        if (0..=u32::MAX as i64).contains(&i) {
            return Some(i as u32);
        }
        return None;
    }
    if let Some(u) = n.as_u64() {
        if u <= u32::MAX as u64 {
            return Some(u as u32);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Manifest configSchema subset
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigPropertyType {
    String,
    Number,
    Integer,
    Boolean,
    Enum,
}

#[derive(Debug, Clone)]
pub struct ConfigProperty {
    pub name: String,
    pub kind: ConfigPropertyType,
    pub title: Option<String>,
    pub description: Option<String>,
    pub default: Option<Value>,
    pub enum_values: Vec<Value>,
    pub minimum: Option<f64>,
    pub maximum: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct ConfigSchema {
    pub properties: Vec<ConfigProperty>,
    pub required: Vec<String>,
}

impl ConfigSchema {
    pub fn is_required(&self, name: &str) -> bool {
        self.required.iter().any(|r| r == name)
    }

    pub fn property(&self, name: &str) -> Option<&ConfigProperty> {
        self.properties.iter().find(|p| p.name == name)
    }
}

const SCHEMA_KEYS: [&str; 3] = ["type", "properties", "required"];
const PROPERTY_KEYS: [&str; 7] = [
    "type",
    "title",
    "description",
    "default",
    "enum",
    "minimum",
    "maximum",
];

/// Parse the supported JSON-Schema subset used by `configSchema`.
pub fn parse_config_schema(schema: &Value) -> Result<ConfigSchema, String> {
    let obj = schema
        .as_object()
        .ok_or_else(|| "must be an object".to_string())?;
    for key in obj.keys() {
        if !SCHEMA_KEYS.contains(&key.as_str()) {
            return Err(format!("unknown field \"{key}\""));
        }
    }
    match obj.get("type") {
        Some(Value::String(t)) if t == "object" => {}
        Some(Value::String(t)) => {
            return Err(format!("type must be \"object\" (got \"{t}\")"));
        }
        Some(_) => return Err("type must be the string \"object\"".into()),
        None => return Err("type is required and must be \"object\"".into()),
    }

    let properties_obj = match obj.get("properties") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Err("properties must be an object".into()),
    };

    let mut properties = Vec::new();
    let mut names: Vec<String> = Vec::new();
    if let Some(props) = properties_obj {
        for (name, spec) in props {
            if name.is_empty() {
                return Err("property names must not be empty".into());
            }
            let prop = parse_property(name, spec)?;
            names.push(name.clone());
            properties.push(prop);
        }
    }

    let mut required = Vec::new();
    match obj.get("required") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) => {
            for (i, item) in items.iter().enumerate() {
                let name = item
                    .as_str()
                    .ok_or_else(|| format!("required[{i}] must be a string"))?;
                if !names.iter().any(|n| n == name) {
                    return Err(format!(
                        "required[{i}] \"{name}\" is not defined in properties"
                    ));
                }
                if required.iter().any(|r| r == name) {
                    return Err(format!("required contains duplicate \"{name}\""));
                }
                required.push(name.to_string());
            }
        }
        Some(_) => return Err("required must be an array of strings".into()),
    }

    Ok(ConfigSchema {
        properties,
        required,
    })
}

fn parse_property(name: &str, spec: &Value) -> Result<ConfigProperty, String> {
    let obj = spec
        .as_object()
        .ok_or_else(|| format!("property \"{name}\" must be an object"))?;
    for key in obj.keys() {
        if !PROPERTY_KEYS.contains(&key.as_str()) {
            return Err(format!("property \"{name}\": unknown field \"{key}\""));
        }
    }
    let type_str = match obj.get("type") {
        Some(Value::String(t)) => t.as_str(),
        Some(_) => return Err(format!("property \"{name}\": type must be a string")),
        None => return Err(format!("property \"{name}\": type is required")),
    };
    let kind = match type_str {
        "string" => ConfigPropertyType::String,
        "number" => ConfigPropertyType::Number,
        "integer" => ConfigPropertyType::Integer,
        "boolean" => ConfigPropertyType::Boolean,
        "enum" => ConfigPropertyType::Enum,
        other => {
            return Err(format!(
                "property \"{name}\": unsupported type \"{other}\" (expected string, number, integer, boolean or enum)"
            ));
        }
    };

    let optional_string = |field: &str| -> Result<Option<String>, String> {
        match obj.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(format!("property \"{name}\": {field} must be a string")),
        }
    };
    let title = optional_string("title")?;
    let description = optional_string("description")?;

    let mut enum_values = Vec::new();
    let default_value = obj.get("default").filter(|v| !v.is_null()).cloned();
    let mut default = default_value;

    if kind == ConfigPropertyType::Enum {
        let items = match obj.get("enum") {
            Some(Value::Array(items)) => items,
            Some(_) => return Err(format!("property \"{name}\": enum must be an array")),
            None => {
                return Err(format!(
                    "property \"{name}\": enum is required when type is \"enum\""
                ));
            }
        };
        if items.is_empty() {
            return Err(format!("property \"{name}\": enum must not be empty"));
        }
        for (i, item) in items.iter().enumerate() {
            if !is_primitive(item) {
                return Err(format!(
                    "property \"{name}\": enum[{i}] must be a string, number or boolean"
                ));
            }
        }
        enum_values = items.clone();
        if let Some(d) = &default {
            if !enum_values.iter().any(|e| values_equal(e, d)) {
                return Err(format!(
                    "property \"{name}\": default value is not one of the enum values"
                ));
            }
        } else {
            default = Some(enum_values[0].clone());
        }
    } else if obj.get("enum").is_some() {
        return Err(format!(
            "property \"{name}\": \"enum\" is only allowed when type is \"enum\""
        ));
    }

    let optional_number = |field: &str| -> Result<Option<f64>, String> {
        match obj.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => v
                .as_f64()
                .filter(|f| f.is_finite())
                .map(Some)
                .ok_or_else(|| format!("property \"{name}\": {field} must be a finite number")),
        }
    };
    let minimum = optional_number("minimum")?;
    let maximum = optional_number("maximum")?;
    if matches!(minimum, Some(_)) || matches!(maximum, Some(_)) {
        if !matches!(
            kind,
            ConfigPropertyType::Number | ConfigPropertyType::Integer
        ) {
            return Err(format!(
                "property \"{name}\": minimum/maximum are only allowed for number and integer"
            ));
        }
    }
    if let (Some(min), Some(max)) = (minimum, maximum) {
        if min > max {
            return Err(format!(
                "property \"{name}\": minimum ({min}) must not be greater than maximum ({max})"
            ));
        }
    }

    let mut prop = ConfigProperty {
        name: name.to_string(),
        kind,
        title,
        description,
        default: None,
        enum_values,
        minimum,
        maximum,
    };
    if let Some(d) = default {
        let normalized = validate_value(&prop, &d, false)
            .map_err(|e| format!("property \"{name}\": invalid default value: {e}"))?;
        prop.default = Some(normalized);
    }

    Ok(prop)
}

fn is_primitive(value: &Value) -> bool {
    matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_))
}

pub(crate) fn values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => match (na.as_f64(), nb.as_f64()) {
            (Some(x), Some(y)) => x == y,
            _ => na == nb,
        },
        _ => a == b,
    }
}

fn as_integer_f64(value: &Value) -> Option<f64> {
    let n = value.as_number()?;
    if let Some(i) = n.as_i64() {
        return Some(i as f64);
    }
    if let Some(u) = n.as_u64() {
        return Some(u as f64);
    }
    let f = n.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 {
        Some(f)
    } else {
        None
    }
}

/// Validate `value` against a property spec and return its normalized form
/// (integer-valued floats are folded to JSON integers).
pub(crate) fn validate_value(
    prop: &ConfigProperty,
    value: &Value,
    required: bool,
) -> Result<Value, String> {
    match prop.kind {
        ConfigPropertyType::String => {
            let s = value
                .as_str()
                .ok_or_else(|| "must be a string".to_string())?;
            if required && s.trim().is_empty() {
                return Err("must not be empty".into());
            }
            Ok(value.clone())
        }
        ConfigPropertyType::Number => {
            let n = value
                .as_f64()
                .filter(|f| f.is_finite())
                .ok_or_else(|| "must be a finite number".to_string())?;
            if let Some(min) = prop.minimum {
                if n < min {
                    return Err(format!("must be >= {min}"));
                }
            }
            if let Some(max) = prop.maximum {
                if n > max {
                    return Err(format!("must be <= {max}"));
                }
            }
            Ok(value.clone())
        }
        ConfigPropertyType::Integer => {
            let n = as_integer_f64(value).ok_or_else(|| "must be an integer".to_string())?;
            if let Some(min) = prop.minimum {
                if n < min {
                    return Err(format!("must be >= {min}"));
                }
            }
            if let Some(max) = prop.maximum {
                if n > max {
                    return Err(format!("must be <= {max}"));
                }
            }
            if value.is_i64() || value.is_u64() {
                Ok(value.clone())
            } else if n >= i64::MIN as f64 && n <= i64::MAX as f64 {
                Ok(Value::Number(serde_json::Number::from(n as i64)))
            } else {
                Ok(value.clone())
            }
        }
        ConfigPropertyType::Boolean => {
            if value.is_boolean() {
                Ok(value.clone())
            } else {
                Err("must be a boolean".into())
            }
        }
        ConfigPropertyType::Enum => {
            if prop.enum_values.iter().any(|v| values_equal(v, value)) {
                // Return the canonical enum entry so `1` vs `1.0` style
                // variants are normalized consistently.
                if let Some(canonical) = prop.enum_values.iter().find(|v| values_equal(v, value)) {
                    Ok(canonical.clone())
                } else {
                    Ok(value.clone())
                }
            } else {
                Err(format!(
                    "must be one of {}",
                    serde_json::to_string(&prop.enum_values).unwrap_or_else(|_| "[]".into())
                ))
            }
        }
    }
}

fn config_error(message: impl Into<String>) -> PluginError {
    PluginError::new(PluginErrorCode::InvalidConfig, message)
}

/// Validate `input` against the config schema and return the effective config:
/// schema properties only (unknown keys dropped), defaults filled in for
/// missing keys, `required` enforced. Without a schema the config is always `{}`.
pub fn apply_config_strict(schema: Option<&Value>, input: &Value) -> PluginResult<Value> {
    let Some(schema) = schema else {
        return Ok(Value::Object(Map::new()));
    };
    let parsed = parse_config_schema(schema).map_err(|e| {
        PluginError::new(
            PluginErrorCode::InvalidManifest,
            format!("configSchema: {e}"),
        )
    })?;
    let input_obj = input
        .as_object()
        .ok_or_else(|| config_error("config must be an object"))?;
    let mut out = Map::new();
    for prop in &parsed.properties {
        let provided = input_obj.get(&prop.name).filter(|v| !v.is_null());
        let value = match (provided, &prop.default) {
            (Some(v), _) => v.clone(),
            (None, Some(d)) => d.clone(),
            (None, None) => {
                if parsed.is_required(&prop.name) {
                    return Err(config_error(format!("field \"{}\" is required", prop.name)));
                }
                continue;
            }
        };
        let required = parsed.is_required(&prop.name);
        let normalized = validate_value(prop, &value, required)
            .map_err(|reason| config_error(format!("field \"{}\" {reason}", prop.name)))?;
        out.insert(prop.name.clone(), normalized);
    }
    Ok(Value::Object(out))
}

/// Best-effort config used for summaries/runtime: keeps only valid saved
/// values, fills defaults where it can, never fails.
pub fn apply_config_lenient(schema: Option<&Value>, saved: &Value) -> Value {
    let Some(schema) = schema else {
        return Value::Object(Map::new());
    };
    let Ok(parsed) = parse_config_schema(schema) else {
        return Value::Object(Map::new());
    };
    let saved_obj = saved.as_object();
    let mut out = Map::new();
    for prop in &parsed.properties {
        let required = parsed.is_required(&prop.name);
        let mut candidates: Vec<&Value> = Vec::new();
        if let Some(v) = saved_obj
            .and_then(|m| m.get(&prop.name))
            .filter(|v| !v.is_null())
        {
            candidates.push(v);
        }
        if let Some(d) = &prop.default {
            candidates.push(d);
        }
        for candidate in candidates {
            if let Ok(normalized) = validate_value(prop, candidate, required) {
                out.insert(prop.name.clone(), normalized);
                break;
            }
        }
    }
    Value::Object(out)
}

#[cfg(test)]
pub(crate) fn minimal_manifest_json(id: &str) -> Value {
    serde_json::json!({
        "schemaVersion": 1,
        "id": id,
        "name": "Test Plugin",
        "version": "1.0.0",
        "description": "",
        "kind": "provider",
        "capabilities": ["provider.chat"],
        "luaApiVersion": 1,
        "entry": "main.lua"
    })
}

#[cfg(test)]
pub(crate) fn minimal_manifest(id: &str) -> PluginManifest {
    PluginManifest::from_value(&minimal_manifest_json(id)).expect("valid minimal manifest")
}
