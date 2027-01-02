//! Local, request-scoped substitution for text sent to model providers.
//! Only the in-memory, per-store history retains recent values. Never log them.

pub mod history;
mod syntax;

use aho_corasick::{AhoCorasick, MatchKind};
use hmac::{Hmac, Mac};
use regex::{Captures, Regex};
use serde_json::Value;
use sha2::Sha256;
use std::{collections::HashMap, sync::LazyLock};

pub const SETTING: &str = "privacy.redactionEnabled";
pub const FIELDS: &[&str] = &[
    "apiKey",
    "privateKey",
    "token",
    "password",
    "email",
    "phone",
    "idCard",
    "bankCard",
];

// Match common environment names, HTTP headers and JSON/form keys. Reuse the
// same names for credentials supplied as structured tool arguments.
const SECRET_NAME: &str = r"(?ix:
    (?: (?-u:\b) (?:[a-z0-9]+[_-])* )?
    (?:
       (?P<apiKey>api[\x20_-]?key|access[_-]?key(?:[_-]?id)?|(?:client[_-]?)?secret(?:[_-]?(?:access[_-]?)?key)?|密钥)
      |(?P<privateKey>private[_-]?key|私钥)
      |(?P<token>authorization|(?:access|refresh|auth|id)?[_-]?token|令牌)
      |(?P<password>pass(?:word|wd|phrase)|pwd|密码|口令)
    )
)";
const PEM: &str = r"(?s-x:-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----.*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|\z))";

static KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^{SECRET_NAME}$")).unwrap());

// A single pass over the original input prevents nested substitutions, e.g.
// when a PEM block is assigned to PRIVATE_KEY or a token resembles a card.
static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    let assigned = format!(
        r#"(?x)
        (?:
          (?P<name>{SECRET_NAME})["']?[\x20\t]*(?P<sep>[:=：]|是|为)[\x20\t]*
          | --(?i:(?P<flag_password>password|passphrase)|(?P<flag_key>api-key)|token|access-token)[\x20\t]+
        )
        (?i:(?P<scheme>bearer|basic)[\x20\t]+)?
        (?:
          ["']?(?P<key_block>{PEM})
          | "(?P<double>(?:\\.|[^"\\\r\n])+)(?:"|\z)
          | '(?P<single>[^'\r\n]+)(?:'|\z)
          | (?P<bare>[^\s"'&,，;；。}}]+)
        )"#
    );
    let standalone = r"(?x)
        [a-zA-Z][a-zA-Z0-9+.-]*://[^:/@\s]+:(?P<url_password>[^/@\s]+)@
      | (?P<email>[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})
      | (?-u:\b)(?P<key>sk-[a-zA-Z0-9_-]{8,}|AIza[a-zA-Z0-9_-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16})
      | (?-u:\b)(?P<access>(?:gh[pousr]_|github_pat_|xox[baprs]-)[a-zA-Z0-9_-]{8,}|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)
      | (?-u:\b)(?i:bearer)[\x20\t]+(?P<bearer>[a-zA-Z0-9+/=_.~-]+)
      | (?P<idCard>[1-9][0-9]{5}(?:18|19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])[0-9]{3}[0-9Xx])
      | (?P<phone>(?:\+?86[\x20-]?)?1[3-9][0-9][\x20-]?[0-9]{4}[\x20-]?[0-9]{4})
      | (?P<bankCard>[3-6][0-9]{14,18}|[3-6][0-9]{3}(?:[\x20-][0-9]{4}){3}(?:[\x20-][0-9]{3}(?-u:\b))?)
    ";
    Regex::new(&format!("(?P<pem>{PEM})|{assigned}|{standalone}")).unwrap()
});

fn kind(c: &Captures<'_>) -> &'static str {
    if c.name("pem").is_some() {
        return "privateKey";
    }
    if c.name("url_password").is_some() || c.name("flag_password").is_some() {
        return "password";
    }
    if c.name("key").is_some() || c.name("flag_key").is_some() {
        return "apiKey";
    }
    FIELDS
        .iter()
        .copied()
        .find(|field| c.name(field).is_some())
        .unwrap_or("token")
}

static TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[WB_[a-zA-Z]+_[0-9a-f]{16}_[0-9]+\]|\[REDACTED_[a-zA-Z]+\]").unwrap()
});

/// A complete chat alias, as distinct from a literal marker in a log or a glob.
pub fn has_chat_alias(text: &str) -> bool {
    text.contains("[WB_") && TAG.find_iter(text).any(|m| m.as_str().starts_with("[WB_"))
}

fn is_tag(value: &str) -> bool {
    value.starts_with('[')
        && TAG
            .find(value)
            .is_some_and(|m| m.range() == (0..value.len()))
}

// Also recognize generic masks supplied by a relay and damaged/old chat tags.
// They have no trustworthy inverse and must never become filesystem targets.
static PATH_MASK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\[(?:WB_(?:[a-z]+(?:_|\])|\.|…)|REDACTED(?:\]|_))|\bWB_[a-z]+_[0-9a-f]{16}_\d+",
    )
    .unwrap()
});

/// Generic masks, malformed aliases, or request tags that are still present
/// after authorized restoration cannot identify a durable fact.
pub fn has_unresolved_mask(text: &str) -> bool {
    static CONTACT_MARKER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)WB_(?:email|phone|idCard|bankCard)_").unwrap());
    PATH_MASK.is_match(text) || CONTACT_MARKER.is_match(text)
}

/// Do not split a recognizable value before the chat redactor gets to see
/// it. A fragment can leak information and cannot be resolved as a contact.
pub fn memory_excerpt(text: &str, limit: usize) -> String {
    let Some((cut, _)) = text.char_indices().nth(limit) else {
        return text.to_owned();
    };
    let end = PATTERN
        .find_iter(text)
        .take_while(|m| m.start() < cut)
        .find(|m| m.end() > cut)
        .map_or(cut, |m| m.start());
    format!("{}…", &text[..end])
}

/// A window around a UTF-8 byte boundary. Both cuts protect the original
/// values before redaction. Ellipses count toward the caller's budget.
pub fn memory_window(text: &str, focus: usize, limit: usize) -> String {
    if limit == 0 {
        return String::new();
    }
    if text.chars().nth(limit).is_none() {
        return text.to_owned();
    }
    let focus = if text.is_char_boundary(focus) {
        focus
    } else {
        0
    };
    let mut start = text[..focus]
        .char_indices()
        .rev()
        .nth((limit / 4).min(240))
        .map_or(0, |(pos, _)| pos);
    if start > 0 {
        if let Some(hit) = PATTERN
            .find_iter(text)
            .take_while(|m| m.start() < start)
            .find(|m| m.end() > start)
        {
            start = if hit.end() <= focus {
                hit.end()
            } else {
                hit.start()
            };
        }
    }
    let prefix = if start > 0 { "…" } else { "" };
    let available = limit - usize::from(start > 0);
    if available == 0 {
        return prefix.to_owned();
    }
    let rest = &text[start..];
    if rest.chars().nth(available).is_none() {
        return format!("{prefix}{rest}");
    }
    format!("{prefix}{}", memory_excerpt(rest, available - 1))
}

#[test]
fn windows_cut_neither_side_of_credentials_and_keep_the_focus() {
    let value = "user-sample+long-address@example.org";
    let text = format!(
        "{} {value} 结果 微调 {}",
        "界".repeat(100),
        "长".repeat(100)
    );
    for n in 0..90 {
        let fragment = memory_window(&text, text.find("结果").unwrap(), n);
        assert!(fragment.chars().count() <= n);
        assert!(
            !fragment.contains('@') && !fragment.contains("org"),
            "{fragment}"
        );
        if n > 12 {
            assert!(fragment.contains("结果"));
        }
    }
    let focus = text.find(value).unwrap();
    let fragment = memory_window(&text, focus, 85);
    assert!(fragment.contains(value));
    assert!(!memory_window(&text, focus, 34).contains("user-"));
    assert!(memory_window(&text, 1, 17).chars().count() <= 17);
}

#[test]
fn memory_excerpt_avoids_partial_secrets_and_contacts() {
    for field in ["a+ops@example.org", "+86 138-0013-8000", "password=private"] {
        let original = format!("联系 {field} 后续");
        for n in 1..field.len() {
            assert_eq!(memory_excerpt(&original, 3 + n), "联系 …");
        }
        assert_eq!(
            memory_excerpt(&original, 3 + field.len()),
            format!("联系 {field}…")
        );
        assert_eq!(memory_excerpt(&original, 99), original);
    }
}

// Keep redaction and exact local lookups on the same field boundaries.
// A substring search for the value can point inside a different email.
fn detected_values(text: &str) -> impl Iterator<Item = (&'static str, regex::Match<'_>, bool)> {
    let mut search = 0;
    std::iter::from_fn(move || loop {
        let c = PATTERN.captures_at(text, search)?;
        let field = kind(&c);
        let matched = c.get(0).unwrap();
        search = matched.end();
        if let Some(resume) = syntax::skip_assignment(text, &c) {
            // Skip the syntax only. An operand, environment path or nested
            // object can still contain a standalone credential or contact.
            search = resume;
            continue;
        }
        if matches!(field, "idCard" | "phone" | "bankCard")
            && (text[..matched.start()].ends_with(|ch: char| ch.is_ascii_digit())
                || text[matched.end()..].starts_with(|ch: char| ch.is_ascii_digit()))
        {
            continue;
        }
        let value = [
            "key_block",
            "double",
            "single",
            "bare",
            "bearer",
            "url_password",
        ]
        .iter()
        .find_map(|name| c.name(name))
        .unwrap_or(matched);
        if is_tag(value.as_str()) {
            continue;
        }
        return Some((field, value, value.start() == matched.start()));
    })
}

/// UTF-8 byte offsets of literal identifiers, in source order. The first
/// classification of each literal wins, as for request redaction. Never
/// index a value classified as a credential, a chat alias or a session key.
pub fn memory_identifier_spans(text: &str) -> Vec<(usize, &str)> {
    if !text.contains('@') && text.bytes().filter(u8::is_ascii_digit).take(11).count() < 11 {
        return Vec::new();
    }
    let mut seen = std::collections::HashSet::new();
    detected_values(text)
        .filter_map(|(field, value, _)| {
            if seen.insert(value.as_str())
                && matches!(field, "phone" | "email" | "idCard" | "bankCard")
            {
                Some((value.start(), value.as_str()))
            } else {
                None
            }
        })
        .collect()
}

/// Return only literal contact/identity fields present in this text. Do
/// not make credentials, session keys, or the redaction history searchable.
pub fn memory_identifiers(text: &str) -> Vec<String> {
    memory_identifier_spans(text)
        .into_iter()
        .map(|(_, value)| value.to_owned())
        .collect()
}

#[test]
fn contact_positions_preserve_full_values_and_credential_precedence() {
    let text = "malex@example.org alex@example.org password=hidden@example.org hidden@example.org";
    assert_eq!(
        memory_identifier_spans(text),
        [(0, "malex@example.org"), (18, "alex@example.org")]
    );
    let repeated = "before 013812345678, after 13812345678, again 13812345678";
    assert_eq!(
        memory_identifier_spans(repeated),
        [(repeated.find("after ").unwrap() + 6, "13812345678")]
    );
}

/// Shell text is executable, so even a valid request alias must never be
/// interpolated here. Look for a masked path component or a bare directory
/// operand, while allowing literal markers in e.g. a log search.
pub fn has_masked_command_path(text: &str) -> bool {
    if !PATH_MASK.is_match(text) {
        return false;
    }
    let mut directory_operand = false;
    for word in text
        .split(|c: char| {
            c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | ')' | '<' | '>' | '=')
        })
        .map(|word| word.trim_matches(['"', '\'']))
        .filter(|word| !word.is_empty())
    {
        if (directory_operand || word.contains(['/', '\\'])) && PATH_MASK.is_match(word) {
            return true;
        }
        directory_operand = (directory_operand
            && (word.starts_with('-') || word.eq_ignore_ascii_case("/d")))
            || ["cd", "chdir", "pushd", "set-location"]
                .iter()
                .any(|cmd| word.eq_ignore_ascii_case(cmd));
    }
    false
}

fn in_path(text: &str, start: usize, end: usize) -> bool {
    // The match can be part of a filename, e.g. /reports/run-13800138000.txt.
    // Bound the lookback for large tool outputs with many adjacent matches.
    let from = text[..start]
        .char_indices()
        .rev()
        .take(512)
        .take_while(|(_, c)| !matches!(c, '\n' | '\r' | '\t' | '"' | '\'' | '=' | '`'))
        .last()
        .map_or(start, |(index, _)| index);
    let prefix = text[from..start].trim_start();
    // Spaces are valid inside a quoted or standalone absolute path. In prose,
    // an earlier directory must not turn an unrelated value into a path alias.
    let absolute =
        prefix.starts_with('/') || prefix.get(1..3).is_some_and(|s| matches!(s, ":\\" | ":/"));
    let token = if absolute {
        prefix
    } else {
        prefix
            .rsplit(char::is_whitespace)
            .next()
            .unwrap_or_default()
    };
    !token.contains("://")
        && !token.starts_with("//")
        && !token.starts_with(r"\\")
        && (token.contains(['/', '\\']) || text[end..].starts_with(['/', '\\']))
}

struct Alias {
    field: String,
    tag: String,
    order: usize,
    path: bool,
}

#[derive(Default)]
pub struct Redactor {
    substitutions: usize,
    chat_key: Option<Hmac<Sha256>>,
    secrets: Option<Secrets>,
    aliases: HashMap<String, Alias>,
}

// A later request may contain a previous alias. Avoid issuing one whose
// digits would be redacted again as a phone or card. Keep existing spellings
// when safe, and never exempt tag-shaped strings from privacy checks.
fn chat_alias(key: &Hmac<Sha256>, field: &str, value: &str) -> String {
    for attempt in 0u8..8 {
        let mut mac = key.clone();
        if attempt != 0 {
            // Separate retries from the ordinary field namespace.
            mac.update(&[0, attempt]);
        }
        mac.update(field.as_bytes());
        mac.update(&[0]);
        mac.update(value.as_bytes());
        let digest = mac.finalize().into_bytes();
        // Both clients and their path guards expect hex + decimal.
        let prefix = u64::from_be_bytes(digest[..8].try_into().unwrap());
        let suffix = u32::from_be_bytes(digest[8..12].try_into().unwrap());
        let tag = format!("[WB_{field}_{prefix:016x}_{suffix}]");
        if !PATTERN.is_match(&tag) {
            return tag;
        }
    }
    format!("[REDACTED_{field}]")
}

impl Redactor {
    pub fn for_chat() -> Self {
        Self::for_session(&uuid::Uuid::new_v4(), "")
    }

    // Only the local session key is stable. Derive tags from the actual
    // value, not its position: a changed/compacted history must never cause a
    // tag from an earlier request to expand to a different secret.
    pub fn for_session(session_key: &uuid::Uuid, session: &str) -> Self {
        let mut key = Hmac::<Sha256>::new_from_slice(session_key.as_bytes()).expect("HMAC key");
        key.update(&(session.len() as u64).to_be_bytes());
        key.update(session.as_bytes());
        Self {
            chat_key: Some(key),
            ..Default::default()
        }
    }

    pub fn changed(&self) -> bool {
        self.substitutions > 0
    }

    fn substitute(&mut self, field: &str, value: &str, path: bool) -> String {
        self.substitutions += 1;
        let order = self.aliases.len();
        self.aliases
            .entry(value.to_owned())
            .and_modify(|alias| alias.path |= path)
            .or_insert_with(|| Alias {
                order,
                path,
                field: field.to_string(),
                tag: match &self.chat_key {
                    Some(key) => chat_alias(key, field, value),
                    None => format!("[REDACTED_{field}]"),
                },
            })
            .tag
            .clone()
    }

    pub fn hits(&self) -> impl Iterator<Item = (&str, &str, &str)> {
        let mut entries: Vec<_> = self.aliases.iter().collect();
        entries.sort_unstable_by_key(|(_, alias)| std::cmp::Reverse(alias.order));
        entries
            .into_iter()
            .map(|(original, alias)| (alias.field.as_str(), original.as_str(), alias.tag.as_str()))
    }

    pub fn into_restorer(self) -> Option<Restorer> {
        if self.chat_key.is_none() || self.aliases.is_empty() {
            return None;
        }
        Some(Restorer(
            self.aliases
                .into_iter()
                // Generic masks carry no authority to reveal a literal.
                .filter(|(_, alias)| alias.tag.starts_with("[WB_"))
                .map(|(value, alias)| {
                    (
                        alias.tag,
                        Replacement {
                            value,
                            path: alias.path,
                        },
                    )
                })
                .collect(),
        ))
    }

    /// An echoed password can appear in later history without the original
    /// "password=" label. Match exact known values in addition to the patterns.
    pub fn begin_literal_pass(&mut self, mut secrets: Vec<(String, String)>) -> bool {
        // Include this request even before it enters history. A secret may
        // appear both labeled and unlabeled, in either order.
        secrets.extend(
            self.hits()
                .filter(|(field, original, _)| {
                    matches!(*field, "password" | "token" | "apiKey" | "privateKey")
                        && original.len() <= history::MAX_VALUE_BYTES
                })
                .take(history::MAX_ENTRIES)
                .map(|(field, original, _)| (field.to_owned(), original.to_owned())),
        );
        self.secrets = Secrets::new(secrets);
        self.secrets.is_some()
    }

    /// Structured tool data can carry credentials with no recognizable prefix.
    /// Keep ordinary object keys and the types of unrelated arguments intact.
    pub fn json(&mut self, value: &mut Value) {
        self.field(None, value);
    }

    fn field(&mut self, secret: Option<&str>, value: &mut Value) {
        if secret.is_some() && self.secrets.is_some() {
            // An explicitly labeled field was already replaced in pass one.
            return;
        }
        match value {
            Value::Object(entries) => {
                // Tool output can be keyed by an email, account number, etc.
                // Use the original key to classify its value before masking it.
                for (mut key, mut item) in std::mem::take(entries) {
                    let key_kind = KEY.captures(&key).as_ref().map(kind);
                    self.mask(&mut key);
                    self.field(key_kind.or(secret), &mut item);
                    entries.insert(key, item);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.field(secret, item);
                }
            }
            Value::String(text) if !text.is_empty() && !is_tag(text) => {
                if let Some(field) = secret {
                    *text = self.substitute(field, text, false);
                } else {
                    self.mask(text);
                }
            }
            Value::Number(number) => {
                let mut text = number.to_string();
                if let Some(field) = secret {
                    *value = Value::String(self.substitute(field, &text, false));
                } else {
                    // Decimal digits alone cannot identify a phone or card.
                    // Check known literals too, except tiny unlabeled counts.
                    let check = if self.secrets.is_some() {
                        text.len() > 2
                    } else {
                        !number.as_f64().is_some_and(|n| n.fract() != 0.0)
                    };
                    if check && self.mask(&mut text) {
                        *value = Value::String(text);
                    }
                }
            }
            _ => {}
        }
    }

    /// A property named "password" is part of the tool's interface. Only its
    /// examples and default are credentials, never the schema type or name.
    pub fn schema(&mut self, schema: &mut Value) {
        self.schema_node(None, schema);
    }

    fn schema_node(&mut self, property: Option<&str>, node: &mut Value) {
        match node {
            Value::Object(items) => {
                for (key, value) in items {
                    match key.as_str() {
                        "properties" => {
                            if let Value::Object(properties) = value {
                                for (name, definition) in properties {
                                    self.schema_node(Some(name), definition);
                                }
                            }
                        }
                        "description" | "title" => self.json(value),
                        "default" | "examples" | "example" | "const" | "enum" => {
                            let secret = property
                                .and_then(|name| KEY.captures(name))
                                .as_ref()
                                .map(kind);
                            self.field(secret, value);
                        }
                        _ => self.schema_node(None, value),
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.schema_node(property, item);
                }
            }
            _ => {}
        }
    }

    /// Tool results and auxiliary model requests often contain a JSON string.
    /// Preserve JSON quoting even when an unquoted number becomes a tag.
    pub fn payload(&mut self, text: &mut String) {
        if text.trim_start().starts_with(['{', '[']) {
            if let Ok(mut data) = serde_json::from_str::<Value>(text) {
                let before = self.substitutions;
                self.json(&mut data);
                if self.substitutions != before {
                    *text = data.to_string();
                }
                return;
            }
        }
        self.mask(text);
    }

    pub fn mask(&mut self, text: &mut String) -> bool {
        let before = self.substitutions;
        if let Some(secrets) = self.secrets.take() {
            secrets.mask(text, self);
            self.secrets = Some(secrets);
            return self.substitutions != before;
        }
        let mut result = String::new();
        let mut copied = 0;
        for (field, value, standalone) in detected_values(text) {
            result.push_str(&text[copied..value.start()]);
            result.push_str(&self.substitute(
                field,
                value.as_str(),
                standalone && in_path(text, value.start(), value.end()),
            ));
            copied = value.end();
        }
        if copied != 0 {
            result.push_str(&text[copied..]);
            *text = result;
        }
        self.substitutions != before
    }
}

/// A bounded string matcher compiled once per request. Short values must be
/// whole words so a PIN cannot corrupt dates, larger numbers or a placeholder.
struct Secrets {
    matcher: AhoCorasick,
    fields: Vec<String>,
}

impl Secrets {
    fn new(values: Vec<(String, String)>) -> Option<Self> {
        if values.is_empty() {
            return None;
        }
        let matcher = AhoCorasick::builder()
            .match_kind(MatchKind::LeftmostLongest)
            .build(values.iter().map(|(_, original)| original))
            .expect("bounded privacy history");
        Some(Self {
            matcher,
            fields: values.into_iter().map(|(field, _)| field).collect(),
        })
    }

    fn mask(&self, text: &mut String, mask: &mut Redactor) {
        if !self.matcher.is_match(text.as_bytes()) {
            return;
        }
        let mut out = String::new();
        let mut last = 0;
        let mut tags = TAG.find_iter(text).peekable();
        for m in self.matcher.find_iter(text.as_bytes()) {
            while tags.peek().is_some_and(|tag| tag.end() <= m.start()) {
                tags.next();
            }
            if tags.peek().is_some_and(|tag| tag.start() < m.end()) {
                continue;
            }
            if !syntax::literal_boundary(text, m.start(), m.end()) {
                continue;
            }
            out.push_str(&text[last..m.start()]);
            out.push_str(&mask.substitute(
                &self.fields[m.pattern().as_usize()],
                &text[m.start()..m.end()],
                in_path(text, m.start(), m.end()),
            ));
            last = m.end();
        }
        if last > 0 {
            out.push_str(&text[last..]);
            *text = out;
        }
    }
}

/// Only placeholders actually sent on this request are eligible for recovery.
/// Do not recursively expand text supplied by the user.
#[derive(Default)]
pub struct Restorer(HashMap<String, Replacement>);

struct Replacement {
    value: String,
    path: bool,
}

/// Separate state for each stream of text (answer or reasoning).
#[derive(Default)]
pub struct ReplyBuffer {
    flushed: bool,
    partial: String,
    location: Location,
}

impl ReplyBuffer {
    pub fn finish(&mut self) -> Option<String> {
        (!self.partial.is_empty()).then(|| std::mem::take(&mut self.partial))
    }
}

// Never expand a placeholder into a remote image or Markdown link target:
// rendering a reply can trigger another network request. Keep the state
// across SSE chunks, even when the URL delimiter itself is split.
#[derive(Default)]
struct Location {
    previous: char,
    in_url: bool,
}

impl Location {
    fn advance(&mut self, text: &str) {
        for ch in text.chars() {
            if matches!((self.previous, ch), ('/', '/') | (']', '(')) {
                self.in_url = true;
            } else if ch.is_whitespace() || matches!(ch, ')' | '>' | '"' | '\'') {
                self.in_url = false;
            }
            self.previous = ch;
        }
    }
}

// An unbracketed list can only be restored as a complete display value.
// Keep SSE buffering bounded even for a malformed or never-ending reply.
const MAX_BARE_DISPLAY_BYTES: usize = 512;
const MAX_BARE_CONTACTS: usize = 8;

impl Restorer {
    // Some readers return the exact opaque value without the surrounding
    // Markdown brackets when asked to output only a contact. Only consider
    // a standalone, complete token. No prefix, substring or fuzzy matching.
    // Never use this for paths, command arguments, credentials or rich text.
    fn plain_contact(&self, text: &str) -> Option<String> {
        let token = text.trim();
        if token.len() > 60 || !(token.starts_with("WB_email_") || token.starts_with("WB_phone_")) {
            return None;
        }
        let alias = format!("[{token}]");
        let entry = self.0.get(&alias)?;
        if entry.path || !memory_identifiers(&entry.value).contains(&entry.value) {
            return None;
        }
        Some(text.replacen(token, &entry.value, 1))
    }

    /// An answer may also be a list, with one exact contact per line.
    /// Do not restore a valid prefix when another line is unknown. Never
    /// apply this compatibility rule to commands, search text or paths.
    fn plain_display(&self, text: &str) -> Option<String> {
        if text.len() > MAX_BARE_DISPLAY_BYTES || !text.trim_start().starts_with("WB_") {
            return None;
        }
        if !text.trim().contains('\n') {
            return self.plain_contact(text);
        }
        let mut out = String::with_capacity(text.len());
        for (index, line) in text.split_inclusive('\n').enumerate() {
            if index >= MAX_BARE_CONTACTS {
                return None;
            }
            out.push_str(&self.plain_contact(line)?);
        }
        Some(out)
    }

    pub fn restore_display(&self, text: &str) -> String {
        self.plain_display(text)
            .unwrap_or_else(|| self.restore(text))
    }

    /// A contact-shaped token pasted into a new chat looks like an
    /// issued token to the model. Report only whether its one explicit
    /// reference lacks a binding in this request. No original is returned.
    pub fn unbound_contact(&self, text: &str) -> bool {
        if !text.contains("[WB_") && !text.contains("[REDACTED_") {
            return false;
        }
        let mut tags = TAG.find_iter(text);
        let Some(tag) = tags.next() else { return false };
        let token = tag.as_str();
        if self.0.contains_key(token)
            || tags.next().is_some()
            || ![
                "[WB_email_",
                "[WB_phone_",
                "[REDACTED_email]",
                "[REDACTED_phone]",
            ]
            .iter()
            .any(|prefix| token.starts_with(prefix))
        {
            return false;
        }
        // A separate, unmasked identifier might support a different
        // lookup even when a quoted placeholder does not.
        memory_identifiers(&text[..tag.start()]).is_empty()
            && memory_identifiers(&text[tag.end()..]).is_empty()
    }

    /// Only the built-in, scoped memory search can resolve contacts locally.
    /// No generic mask, credential, previous request tag or partial expansion
    /// can become a lookup. Never guess the inverse of a redacted embedding.
    pub fn restore_memory_query(&self, query: &mut String) -> bool {
        if let Some(contact) = self.plain_contact(query) {
            *query = contact;
            return true;
        }
        if !has_unresolved_mask(query) {
            return true;
        }
        let mut expected = Vec::new();
        for tag in TAG.find_iter(query) {
            let name = tag.as_str();
            if !["[WB_email_", "[WB_phone_", "[WB_idCard_", "[WB_bankCard_"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
            {
                return false;
            }
            let Some(replacement) = self.0.get(name) else {
                return false;
            };
            expected.push(replacement.value.as_str());
        }
        let restored = self.restore(query);
        if expected.is_empty() || has_unresolved_mask(&restored) {
            return false;
        }
        let ids = memory_identifiers(&restored);
        if !expected
            .iter()
            .all(|value| ids.iter().any(|id| id == value))
        {
            return false;
        }
        *query = restored;
        true
    }

    /// Only replay aliases seen in path context. A token from a password
    /// assignment alone must not be usable as a model-chosen filename.
    pub fn restore_path(&self, path: &mut String) -> bool {
        if !PATH_MASK.is_match(path) {
            return true;
        }
        let restored = TAG.replace_all(path, |captures: &Captures| {
            let tag = &captures[0];
            match self.0.get(tag) {
                Some(entry) if entry.path => entry.value.clone(),
                _ => tag.to_owned(),
            }
        });
        let local = restored.trim_start();
        if PATH_MASK.is_match(&restored)
            || local.starts_with(r"\\")
            || local.starts_with("//")
            || local.contains("://")
        {
            return false;
        }
        *path = restored.into_owned();
        true
    }

    pub fn restore(&self, text: &str) -> String {
        self.expand(&mut Location::default(), text)
    }

    fn expand(&self, location: &mut Location, text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        let mut last = 0;
        for tag in TAG.find_iter(text) {
            let prefix = &text[last..tag.start()];
            location.advance(prefix);
            out.push_str(prefix);
            let value = self.0.get(tag.as_str()).filter(|_| !location.in_url);
            out.push_str(
                value
                    .map(|entry| entry.value.as_str())
                    .unwrap_or(tag.as_str()),
            );
            location.previous = ']';
            last = tag.end();
        }
        location.advance(&text[last..]);
        out.push_str(&text[last..]);
        out
    }

    /// SSE may split a tag at any byte. Hold only a plausible, bounded suffix.
    pub fn delta(&self, buffer: &mut ReplyBuffer, delta: &str) -> String {
        let pending = &mut buffer.partial;
        pending.push_str(delta);
        // Bare tokens have no explicit terminator. Wait until the end
        // of a possible list so a trailing digit cannot change a value.
        if !buffer.flushed && pending.len() <= MAX_BARE_DISPLAY_BYTES {
            let value = pending.trim();
            if ["WB_email_", "WB_phone_"].iter().any(|prefix| {
                prefix.starts_with(value)
                    || (value.starts_with(prefix)
                        && value
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c.is_whitespace()))
            }) {
                return String::new();
            }
        }
        let end = pending
            .rfind('[')
            .filter(|&i| {
                let tail = &pending[i..];
                "[WB_".starts_with(tail)
                    || (tail.starts_with("[WB_")
                        && tail.len() < 64
                        && tail[4..]
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_'))
            })
            .unwrap_or(pending.len());
        let out = self.expand(&mut buffer.location, &pending[..end]);
        buffer.flushed |= end != 0;
        pending.drain(..end);
        out
    }

    pub fn finish_display(&self, buffer: &mut ReplyBuffer) -> Option<String> {
        let pending = buffer.finish()?;
        if !buffer.flushed {
            if let Some(contact) = self.plain_display(&pending) {
                return Some(contact);
            }
        }
        Some(pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn restore_only_a_list_of_complete_current_contact_tokens_for_display() {
        let mut mask = Redactor::for_chat();
        let a = "Flint+qa@example.com";
        let b = "+86 138-0013-8000";
        let mut tag = a.to_string();
        let mut second = b.to_string();
        assert!(mask.mask(&mut tag));
        assert!(mask.mask(&mut second));
        let name = &tag[1..tag.len() - 1];
        let number = &second[1..second.len() - 1];
        let restore = mask.into_restorer().unwrap();
        let positive = format!("{number}  \r\n  {name}\n");
        let negative = [
            format!("{name}\n{number}2"),
            format!("{name}\nWB_phone_broken"),
            format!("{name}\n{name}.txt"),
            format!("{name} {number}"),
            format!("{name}\nhttps://example.org/{number}"),
            format!("{name}\n\n{number}"),
            format!("\u{200b}{name}\n{number}"),
            format!("{name}\n{number}\nplease explain"),
            format!("> {name}\n{number}"),
            format!("{name}\n").repeat(9),
            format!("{name}\n{number}{}", " ".repeat(512)),
        ];
        for (input, want) in std::iter::once((&positive, format!("{b}  \r\n  {a}\n")))
            .chain(negative.iter().map(|s| (s, s.clone())))
        {
            assert_eq!(restore.restore_display(input), want);
            assert_eq!(Restorer::default().restore_display(input), *input);
            assert!(!restore.restore_memory_query(&mut input.clone()));
            assert!(!restore.restore_path(&mut input.clone()));
            let mut pending = ReplyBuffer::default();
            let mut out = String::new();
            for ch in input.chars() {
                out.push_str(&restore.delta(&mut pending, &ch.to_string()));
                assert!(pending.partial.len() <= 512);
            }
            out.push_str(&restore.finish_display(&mut pending).unwrap_or_default());
            assert_eq!(out, want);
        }
    }

    #[test]
    fn a_bare_contact_requires_the_entire_current_token_and_an_isolated_value() {
        for contact in ["amanda+alpha@example.org", "13800138000"] {
            let mut mask = Redactor::for_chat();
            let mut tag = contact.to_owned();
            assert!(mask.mask(&mut tag));
            let restore = mask.into_restorer().unwrap();
            let token = &tag[1..tag.len() - 1];
            let mut query = token.to_owned();
            assert!(restore.restore_memory_query(&mut query));
            assert_eq!(query, contact);
            assert!(!restore.restore_path(&mut token.to_owned()));
            assert_eq!(Restorer::default().restore_display(token), token);
            for (input, expected) in [
                (token.to_owned(), contact.to_owned()),
                (format!(" {token}\n"), format!(" {contact}\n")),
                (format!("{token}1"), format!("{token}1")),
                (
                    format!("https://example.org/{token}"),
                    format!("https://example.org/{token}"),
                ),
                (format!("a {token}"), format!("a {token}")),
                (format!("[{token}"), format!("[{token}")),
                (format!("{token}]"), format!("{token}]")),
            ] {
                assert_eq!(restore.restore_display(&input), expected);
                let mut buf = ReplyBuffer::default();
                let mut result: String = input
                    .chars()
                    .map(|c| restore.delta(&mut buf, &c.to_string()))
                    .collect();
                result.push_str(&restore.finish_display(&mut buf).unwrap_or_default());
                assert_eq!(result, expected);
                if input == expected {
                    assert!(!restore.restore_memory_query(&mut input.clone()));
                }
            }
        }
        assert!(has_unresolved_mask("查一下 WB_email_short"));
        let mut mask = Redactor::for_chat();
        let mut secret = "password=keep-it-private".to_owned();
        mask.mask(&mut secret);
        let restore = mask.into_restorer().unwrap();
        let bare = secret
            .trim_start_matches("password=[")
            .trim_end_matches(']');
        assert_eq!(restore.restore_display(bare), bare);
        assert!(!restore.restore_memory_query(&mut bare.to_owned()));
    }

    #[test]
    fn advertised_fields_are_hidden_in_transit_and_restored_locally() {
        let samples = [
            ("apiKey", "OPENAI_API_KEY=secret-key-value", "secret-key-value"),
            ("privateKey", "PRIVATE_KEY=\"-----BEGIN RSA PRIVATE KEY-----\nMYDATA\n-----END RSA PRIVATE KEY-----\"", "MYDATA"),
            ("token", "Authorization: Bearer super-secret", "super-secret"),
            ("password", "密码是'示例 密码！'", "示例 密码！"),
            ("email", "发给josie+tag@sample.co.uk。", "josie+tag@sample.co.uk"),
            ("phone", "请拨+86 138-0013-8000谢谢", "138-0013-8000"),
            ("idCard", "居民身份证11010519491231002X。", "11010519491231002X"),
            ("bankCard", "储蓄卡6222 0200 0011 2233 445。", "6222 0200 0011 2233 445"),
        ];
        assert_eq!(FIELDS, samples.map(|s| s.0));
        for (field, source, private) in samples {
            let mut mask = Redactor::for_chat();
            let mut text = source.to_owned();
            assert!(mask.mask(&mut text), "{field}");
            assert!(!text.contains(private));
            assert!(mask.changed());
            assert!(text.contains(&format!("[WB_{field}_")), "{field} {text}");
            assert_eq!(mask.into_restorer().unwrap().restore(&text), source);
        }
    }

    #[test]
    fn project_names_and_credentials_in_the_same_sentence() {
        for label in ["仓库 sample-gateway-token 是一个", "项目 demo_token 为一套"] {
            let mut text = format!("{label} Go 网关，token 是private-value");
            assert!(Redactor::default().mask(&mut text));
            assert_eq!(text, format!("{label} Go 网关，token 是[REDACTED_token]"));
        }
        for mut text in [
            "仓库 sample-token 是private-value Go",
            "仓库 sample-token 是一个private-value Go",
            "仓库 sample-token 是一个 Bearer private-value",
            "项目 demo_token 为'private-value'",
            "工程 demo-token = private-value",
        ]
        .map(String::from)
        {
            assert!(Redactor::default().mask(&mut text));
            assert!(!text.contains("private-value"));
        }
    }

    #[test]
    fn matches_raw_secrets_and_adjacent_numbers_but_preserves_ordinary_code() {
        let mut text = "sk-proj-0123456789 ghp_987654321 4111111111111111 13800138000 \
            13901234567 / Bearer abc.DEF-123"
            .to_string();
        Redactor::default().mask(&mut text);
        assert_eq!(
            text,
            "[REDACTED_apiKey] [REDACTED_token] [REDACTED_bankCard] [REDACTED_phone] \
            [REDACTED_phone] / Bearer [REDACTED_token]"
        );
        let mut plain = "task-long-name-1: tokens=4096 http://127.0.0.1:3000 / 2026-12-17 / +12345 / 1738855000000".to_owned();
        assert!(!Redactor::default().mask(&mut plain));
    }

    #[test]
    fn command_and_url_credentials_do_not_become_recoverable_emails() {
        let mut text = r#"--token short-value --password 'two words' postgres://user:pwd@db.example.org/wb --api-key confidential"#.to_owned();
        let mut mask = Redactor::default();
        mask.mask(&mut text);
        assert_eq!(text, "--token [REDACTED_token] --password '[REDACTED_password]' postgres://user:[REDACTED_password]@db.example.org/wb --api-key [REDACTED_apiKey]");
        assert!(mask.into_restorer().is_none());
        let mut broken = r#"{"password":"unfinished"#.to_owned();
        Redactor::default().payload(&mut broken);
        assert!(!broken.contains("unfinished"));
        let mut pem = "PRIVATE_KEY=-----BEGIN OPENSSH PRIVATE KEY-----\nexample\n-----END OPENSSH PRIVATE KEY-----".to_owned();
        Redactor::default().mask(&mut pem);
        assert_eq!(pem, "PRIVATE_KEY=[REDACTED_privateKey]");
    }

    #[test]
    fn schema_metadata_is_masked_without_changing_tool_contracts() {
        let mut schema = json!({"required":["password"], "properties":{
            "password":{"type":"string","default":"short","description":"ask me@example.com"},
            "recipient":{"type":"string","enum":["me@example.com","default"]}
        }});
        Redactor::default().schema(&mut schema);
        assert_eq!(schema["required"], json!(["password"]));
        assert_eq!(
            schema["properties"]["recipient"]["enum"],
            json!(["[REDACTED_email]", "default"])
        );
        assert_eq!(
            schema["properties"]["password"],
            json!({
                "type":"string", "default":"[REDACTED_password]", "description":"ask [REDACTED_email]"
            })
        );
    }

    #[test]
    fn nested_credentials_numbers_and_json_syntax() {
        let mut data = json!({"count": 238, "nested":[{"password":"some words", "apiKey":"opaque",
            "phone":13800138000u64, "ok":true}], "other":null});
        Redactor::default().json(&mut data);
        assert_eq!(
            data,
            json!({"count":238,"nested":[{"password":"[REDACTED_password]",
            "apiKey":"[REDACTED_apiKey]", "phone":"[REDACTED_phone]", "ok":true}], "other":null})
        );
        let mut payload =
            r#"{"phone":13800138000,"nested":[{"token":"opaque"}],"count":42}"#.to_string();
        Redactor::default().payload(&mut payload);
        assert_eq!(
            serde_json::from_str::<Value>(&payload).unwrap(),
            json!({
            "phone":"[REDACTED_phone]", "nested":[{"token":"[REDACTED_token]"}], "count":42})
        );
        let mut raw =
            r#"{"password":"multiple \"words\"", "clientSecret":"secret value", "ok":true}"#
                .to_owned();
        Redactor::default().mask(&mut raw);
        assert_eq!(
            serde_json::from_str::<Value>(&raw).unwrap(),
            json!({
            "password":"[REDACTED_password]","clientSecret":"[REDACTED_apiKey]","ok":true})
        );
    }

    #[test]
    fn remote_paths_and_unrelated_prose_do_not_issue_local_path_aliases() {
        for source in [
            "Open https://example.org/files/13800138000/report",
            "see /docs/ and me@example.org",
        ] {
            let mut mask = Redactor::for_chat();
            let mut text = source.to_owned();
            mask.mask(&mut text);
            let tag = TAG.find(&text).unwrap().as_str();
            assert!(!mask
                .into_restorer()
                .unwrap()
                .restore_path(&mut format!("/local/{tag}")));
        }
    }

    #[test]
    fn masked_command_paths_are_distinct_from_literal_markers() {
        for command in [
            "cd /Users/test/[redacted] && python3 - <<'PY'\nprint(1)\nPY",
            "cd -- '[REDACTED]'",
            "cd /Users/test/\"[redacted]\"",
            "pwd; pushd [redacted]",
            "cat '[REDACTED_email]/report.csv'",
            r#"Set-Location -LiteralPath 'C:\Users\Jane Doe\[redacted]'"#,
            r#"cd /D "[redacted]""#,
            "open('/Users/test/报告-[WB_phone_0123456789abcdef_0].txt')",
            "ls ./[WB_phone_broken]",
        ] {
            assert!(has_masked_command_path(command), "{command}");
        }
        for command in [
            "",
            "cd '/Users/test/my project' && pwd",
            "cat src/[slug]/page.tsx",
            "rg -F '[redacted]' /tmp/log",
            "/bin/echo '[redacted]'",
            "printf '%s' 'token=[REDACTED_token]'",
            "ls ./[a-z]*",
        ] {
            assert!(!has_masked_command_path(command), "{command}");
        }
    }

    #[test]
    fn path_aliases_are_request_local_and_include_literal_pass_matches() {
        let mut mask = Redactor::for_chat();
        let mut labeled = "password=directory-name token=unrelated".to_owned();
        let original = r"C:\Users\directory-name\报告\run 13800138000.txt";
        let mut path = original.to_owned();
        mask.mask(&mut labeled);
        mask.mask(&mut path);
        assert!(mask.begin_literal_pass(vec![]));
        mask.mask(&mut path);
        assert!(path.contains("[WB_password_") && path.contains("[WB_phone_"));
        let restore = mask.into_restorer().unwrap();
        let mut local = path.clone();
        assert!(restore.restore_path(&mut local));
        assert_eq!(local, original);
        let unrelated = labeled.split_once("token=").unwrap().1;
        for invalid in [
            format!("/tmp/{unrelated}"),
            format!("https://example.org/{path}"),
            format!(r"\\server\{path}"),
            format!("{path}/[redacted]"),
            "/tmp/[REDACTED_phone]".into(),
            "/tmp/[WB_phone_0123456789abcdef_9]".into(),
            "/tmp/[WB_phone_broken]".into(),
        ] {
            let mut copy = invalid.clone();
            assert!(!restore.restore_path(&mut copy));
            assert_eq!(copy, invalid);
        }
        assert!(!Restorer::default().restore_path(&mut path));
        assert!(restore.restore_path(&mut "src/[slug]/page.tsx".to_owned()));
    }

    #[test]
    fn tags_are_reused_only_inside_one_request_and_streamed_across_splits() {
        let mask = || {
            let mut mask = Redactor::for_chat();
            let mut text = "amy@example.org".to_string();
            mask.mask(&mut text);
            let mut repeated = "amy@example.org".to_string();
            mask.mask(&mut repeated);
            assert_eq!(repeated, text);
            (text, mask.into_restorer().unwrap())
        };
        let (tag, restore) = mask();
        let (other, _) = mask();
        assert_ne!(other, tag);
        assert_eq!(restore.restore(&other), other);
        let mut pending = ReplyBuffer::default();
        let echoed = format!("看![图片](https://example.org/{tag})。{tag}!");
        let result: String = echoed
            .chars()
            .map(|ch| restore.delta(&mut pending, &ch.to_string()))
            .collect();
        assert_eq!(
            result,
            format!("看![图片](https://example.org/{tag})。amy@example.org!")
        );
        assert_eq!(restore.restore(&echoed), result);
        assert!(pending.finish().is_none());
    }
}
