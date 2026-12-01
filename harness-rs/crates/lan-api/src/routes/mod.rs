//! The API routers: one module for each router the TypeScript server mounted, and what
//! they share.

pub(crate) mod ai;
pub(crate) mod health;
pub(crate) mod im;
pub(crate) mod projects;
pub(crate) mod system;

use serde_json::Value;

/// The decoded capture at `index`, or nothing when the route has no such capture.
pub(crate) fn param(params: &[String], index: usize) -> &str {
    params.get(index).map_or("", String::as_str)
}

/// `recordsFromUnknown`: the elements of `value` that are objects, and nothing at all
/// when `value` is not an array.
pub(crate) fn records_from_unknown(value: Option<&Value>) -> Vec<serde_json::Map<String, Value>> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .cloned()
        .collect()
}

/// `parseInt(value) || fallback`: a whole number read from the start of `value`, and
/// `fallback` when there is none or it reads as zero.
pub(crate) fn parse_int_or(value: Option<&Value>, fallback: f64) -> f64 {
    let parsed = value.and_then(parse_int).filter(|parsed| *parsed != 0.0);
    parsed.unwrap_or(fallback)
}

/// `parseInt(String(value))`: digits from the start of the text, decimal or hex with a
/// `0x`, and nothing when the text does not start with any.
fn parse_int(value: &Value) -> Option<f64> {
    let text = js_to_string(value);
    let text = text.trim_start_matches(is_js_whitespace);
    let (negative, rest) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let (radix, digits) = match rest.as_bytes() {
        [b'0', b'x' | b'X', ..] => (16.0, &rest[2..]),
        _ => (10.0, rest),
    };
    let mut magnitude = 0.0;
    for digit in digits
        .chars()
        .take_while(|character| character.is_digit(radix as u32))
    {
        magnitude = magnitude * radix + digit.to_digit(radix as u32).unwrap_or(0) as f64;
    }
    Some(if negative { -magnitude } else { magnitude })
}

/// The characters `String.prototype.trimStart` takes off: whitespace, a byte order mark.
fn is_js_whitespace(character: char) -> bool {
    character.is_whitespace() || character == '\u{feff}'
}

/// `String(value)`, for what a query string or a body can hold.
fn js_to_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        Value::String(value) => value.clone(),
        Value::Array(items) => items
            .iter()
            // `String` of an array joins its items; a missing item joins as nothing.
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_to_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}
