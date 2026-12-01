//! Text, number and byte handling that does what the TypeScript
//! implementation did, character for character. Everything written to disk or
//! sent to another instance goes through here, so the move into Rust must not
//! change a single byte of it.

use base64::alphabet;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::{DecodePaddingMode, Engine};
use chrono::{TimeZone, Utc};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::types::CLOCK_SKEW_TOLERANCE_MS;

/// Whitespace the way JavaScript's `String.prototype.trim` sees it: its
/// `WhiteSpace` plus `LineTerminator`. That is one character more than Rust's
/// `char::is_whitespace` (the byte-order mark) and one fewer (NEL).
pub(crate) fn is_js_space(c: char) -> bool {
    c == '\u{FEFF}' || (c != '\u{85}' && c.is_whitespace())
}

/// `value.trim()` in JavaScript.
pub(crate) fn trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

/// `value.slice(0, limit)` in JavaScript, which counts UTF-16 code units.
///
/// Where JavaScript would cut a surrogate pair in half and keep a lone
/// surrogate, this leaves the whole character out: a Rust string cannot hold
/// half of one.
pub(crate) fn cut(value: &str, limit: usize) -> &str {
    let mut units = 0;
    for (index, c) in value.char_indices() {
        units += c.len_utf16();
        if units > limit {
            return &value[..index];
        }
    }
    value
}

/// A string from untrusted JSON, or `''`: what `sanitizeText` did.
pub(crate) fn sanitize_text(value: &Value, limit: usize) -> String {
    match value {
        Value::String(text) => sanitize_str(text, limit),
        _ => String::new(),
    }
}

/// The same for text that is known to be a string: trimmed and cut.
pub(crate) fn sanitize_str(text: &str, limit: usize) -> String {
    cut(trim(text), limit).to_string()
}

/// Keeps `[A-Za-z0-9_-]` and the first 160 of them.
pub(crate) fn sanitize_id(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(160)
        .collect()
}

/// Keeps `[A-Za-z0-9_:-]` and the first 220 of them.
pub(crate) fn sanitize_member_id(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == ':' || *c == '-')
        .take(220)
        .collect()
}

/// `value.trim().replace(/\/+$/, '')`.
pub(crate) fn normalize_base_url(value: &str) -> String {
    trim(value).trim_end_matches('/').to_string()
}

/// `new Date().toISOString()`.
pub(crate) fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// `Date.now()`, in milliseconds.
pub(crate) fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// `Date.parse(value)`, as milliseconds since the epoch; `None` where
/// JavaScript would have `NaN`.
/// Whether `first` names a moment before `second`, as far as both can be
/// read. A moment that cannot be read as one is no reason to say yes.
pub(crate) fn earlier(first: &str, second: &str) -> bool {
    match (date_parse_ms(first), date_parse_ms(second)) {
        (Some(first), Some(second)) => first < second,
        _ => false,
    }
}

pub(crate) fn date_parse_ms(value: &str) -> Option<i64> {
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(value) {
        return Some(at.timestamp_millis());
    }
    // A date and time with no zone is read as local time, as JavaScript does.
    for pattern in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(value, pattern) {
            if let Some(local) = chrono::Local.from_local_datetime(&naive).earliest() {
                return Some(local.timestamp_millis());
            }
        }
    }
    // A date on its own is midnight in UTC.
    if let Ok(day) = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return day
            .and_hms_opt(0, 0, 0)
            .map(|midnight| midnight.and_utc().timestamp_millis());
    }
    None
}

/// Whether a time another instance put on something runs further ahead of
/// this machine's clock than [`CLOCK_SKEW_TOLERANCE_MS`] lets it.
pub(crate) fn runs_ahead_of_clock(at_ms: i64) -> bool {
    at_ms > now_ms() + CLOCK_SKEW_TOLERANCE_MS
}

/// A time another instance put on something, as this machine keeps it: one
/// that runs ahead of the clock is this moment. A value that is no time at
/// all is kept as it came, as it always was: it parses as nothing, and so
/// never counts as the newer.
pub(crate) fn within_clock(given: &str) -> String {
    match date_parse_ms(given) {
        Some(at_ms) if runs_ahead_of_clock(at_ms) => now_iso(),
        _ => given.to_string(),
    }
}

/// A time another instance put on a message, as this machine keeps it: one
/// that runs ahead of the clock is this moment, and so is one that is no time
/// at all. Unlike [`within_clock`] this is for things placed in the order of
/// when they were said, and there a value that is no time is worse than one
/// years ahead: it is compared as text, so it sorts wherever its letters
/// fall, and it never counts as the older.
pub(crate) fn within_the_clock(given: &str) -> String {
    match date_parse_ms(given) {
        Some(at_ms) if !runs_ahead_of_clock(at_ms) => given.to_string(),
        _ => now_iso(),
    }
}

fn random_bytes(count: usize) -> Vec<u8> {
    // A version 4 UUID is 16 bytes of the operating system's randomness, which
    // is the only such source in the lockfile that this crate may use.
    let mut bytes = Vec::with_capacity(count);
    while bytes.len() < count {
        bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    }
    bytes.truncate(count);
    bytes
}

/// `randomUUID()`.
pub(crate) fn random_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// `randomBytes(count).toString('hex')`.
pub(crate) fn random_hex(count: usize) -> String {
    random_bytes(count)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `worldbase-` followed by a UUID without its dashes.
pub(crate) fn new_instance_id() -> String {
    format!("worldbase-{}", uuid::Uuid::new_v4().simple())
}

/// `online_<now in base 36>_<4 random bytes in hex>`.
pub(crate) fn new_group_id() -> String {
    let now_ms = Utc::now().timestamp_millis().max(0) as u64;
    format!("online_{}_{}", base36(now_ms), random_hex(4))
}

/// A number the way `Number.prototype.toString(36)` wrote it.
fn base36(mut value: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    // Thirteen digits are the most 64 bits take in base 36.
    let mut digits = [b'0'; 13];
    let mut first = digits.len();
    loop {
        first -= 1;
        digits[first] = DIGITS[(value % 36) as usize];
        value /= 36;
        if value == 0 {
            break;
        }
    }
    String::from_utf8_lossy(&digits[first..]).into_owned()
}

/// Decoding the way Node's `Buffer.from(value, 'base64')` does it: everything
/// that is not a base64 character is skipped, either alphabet is taken,
/// padding is optional and leftover bits at the end are dropped.
const NODE_BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

pub(crate) fn decode_base64(value: &str) -> Vec<u8> {
    let kept: String = value
        .chars()
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            'A'..='Z' | 'a'..='z' | '0'..='9' | '+' | '/' => Some(c),
            _ => None,
        })
        .collect();
    NODE_BASE64.decode(kept).unwrap_or_default()
}

/// `data.toString('base64')`.
pub(crate) fn encode_base64(data: &[u8]) -> String {
    NODE_BASE64.encode(data)
}

/// Lower-case hex SHA-256.
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Whether JavaScript would take `value` for true.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(fields) => !fields.is_empty(),
    }
}

/// A field that is there, whatever it is: what `!== undefined` said of it.
/// Over the wire a field that was `undefined` is the one that is missing, and
/// `null` is a value like any other.
pub(crate) fn defined<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key)
}

/// A finite number, which is the only kind JavaScript keeps.
pub(crate) fn as_finite_number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// `Math.max(0, Math.floor(number))` for a number that came off the wire,
/// stopped at `u32::MAX` rather than made exact past it.
pub(crate) fn non_negative_count(value: &Value) -> u64 {
    match as_finite_number(value) {
        Some(number) if number >= 0.0 => {
            if number >= u64::MAX as f64 {
                u64::MAX
            } else {
                number.floor() as u64
            }
        }
        _ => 0,
    }
}
