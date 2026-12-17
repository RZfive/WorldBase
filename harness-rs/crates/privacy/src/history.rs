//! Per-store, in-memory history. Keep raw values out of Debug and serialization.

use serde_json::{json, Value};
use std::collections::HashSet;
use uuid::Uuid;

pub const MAX_ENTRIES: usize = 50;
pub const MAX_VALUE_BYTES: usize = 16 * 1024;

#[derive(Default)]
pub struct History {
    entries: Vec<Entry>,
}

struct Entry {
    id: String,
    field: String,
    original: String,
    replacement: String,
    source: String,
    updated_at: String,
    count: u64,
}

impl History {
    /// One call per request. Preserve encounter order within a request, and
    /// keep only whole values: a truncated original could never be revealed
    /// correctly and would be unsafe to reuse as a known credential.
    pub fn record<'a>(
        &mut self,
        source: &str,
        updated_at: &str,
        hits: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
    ) {
        if source.len() > 512 || updated_at.len() > 64 {
            return;
        }
        let mut updated = 0;
        for (field, original, replacement) in hits.into_iter().take(MAX_ENTRIES) {
            if original.is_empty()
                || original.len() > MAX_VALUE_BYTES
                || field.len() > 64
                || replacement.len() > 256
                || original == replacement
            {
                continue;
            }
            let previous = self
                .entries
                .iter()
                .position(|e| e.field == field && e.source == source && e.original == original);
            let entry = match previous {
                // Entries in this prefix have already counted this request.
                Some(i) if i < updated => continue,
                Some(i) => {
                    let mut entry = self.entries.remove(i);
                    entry.count = entry.count.saturating_add(1);
                    replacement.clone_into(&mut entry.replacement);
                    updated_at.clone_into(&mut entry.updated_at);
                    entry
                }
                None => Entry {
                    id: Uuid::new_v4().to_string(),
                    field: field.to_owned(),
                    original: original.to_owned(),
                    replacement: replacement.to_owned(),
                    source: source.to_owned(),
                    updated_at: updated_at.to_owned(),
                    count: 1,
                },
            };
            self.entries.insert(updated, entry);
            updated += 1;
        }
        // Evict after processing all hits so a new hit cannot erase the
        // count of another, older hit in the same request.
        self.entries.truncate(MAX_ENTRIES);
    }

    pub fn list(&self) -> Value {
        self.entries
            .iter()
            .map(|e| {
                json!({
                    "id": e.id,
                    "field": e.field,
                    "preview": preview(&e.field, &e.original),
                    "replacement": e.replacement,
                    "source": e.source,
                    "updatedAt": e.updated_at,
                    "count": e.count,
                })
            })
            .collect()
    }

    pub fn reveal(&self, id: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|e| e.id == id)
            .map(|e| e.original.as_str())
    }

    pub fn known_secrets(&self) -> Vec<(String, String)> {
        let mut seen = HashSet::new();
        self.entries
            .iter()
            .filter(|e| {
                matches!(
                    e.field.as_str(),
                    "apiKey" | "privateKey" | "token" | "password"
                )
            })
            .filter(|e| seen.insert((&e.field, &e.original)))
            .map(|e| (e.field.clone(), e.original.clone()))
            .collect()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

fn preview(field: &str, value: &str) -> String {
    // Never display passwords, private keys, short credentials or arbitrary
    // control characters, even if they contain recognizable personal data.
    match field {
        "email" => {
            if let Some((local, _)) = value.split_once('@') {
                if local.len() > 1 && local.as_bytes()[0].is_ascii_alphanumeric() {
                    return format!("{}•••@•••", &local[..1]);
                }
            }
            "•••@•••".into()
        }
        "phone" | "bankCard" | "idCard" | "apiKey" | "token"
            if value.is_ascii() && value.len() >= 11 =>
        {
            let tail = &value[value.len() - 4..];
            if tail.bytes().all(|b| b.is_ascii_alphanumeric()) {
                format!("••••{tail}")
            } else {
                "••••".into()
            }
        }
        _ => "••••".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_hide_credentials_and_personal_data_until_revealed() {
        let hits = [
            ("password", "abc", "[password]"),
            (
                "privateKey",
                "-----BEGIN PRIVATE KEY-----秘密",
                "[privateKey]",
            ),
            ("apiKey", "sk-example1234", "[apiKey]"),
            ("token", "短令牌", "[token]"),
            ("email", "user@example.com", "[email]"),
            ("phone", "+86 138 0013 8000", "[phone]"),
            ("bankCard", "4111111111111111", "[bankCard]"),
            ("idCard", "11010519491231002X", "[idCard]"),
        ];
        let mut history = History::default();
        history.record("chat", "2026-12-17T12:00:00Z", hits);
        let list = history.list();
        assert_eq!(list.as_array().unwrap().len(), hits.len());
        for (row, (field, original, replacement)) in list.as_array().unwrap().iter().zip(hits) {
            let id = row["id"].as_str().unwrap();
            assert!(Uuid::parse_str(id).is_ok());
            assert_eq!(history.reveal(id), Some(original));
            assert_eq!(row["field"], field);
            assert_eq!(row["replacement"], replacement);
            assert!(row.get("original").is_none());
            assert_ne!(row["preview"], original);
        }
        assert_eq!(list[0]["preview"], "••••");
        assert_eq!(list[1]["preview"], "••••");
        assert_eq!(list[2]["preview"], "••••1234");
        assert_eq!(list[3]["preview"], "••••");
        assert_eq!(list[4]["preview"], "u•••@•••");
        assert_eq!(list[5]["preview"], "••••8000");
        assert_eq!(list[7]["preview"], "••••002X");
        assert_eq!(
            history.known_secrets(),
            hits[..4]
                .iter()
                .map(|(field, value, _)| (field.to_string(), value.to_string()))
                .collect::<Vec<_>>()
        );
        history.clear();
        assert_eq!(history.list(), json!([]));
        assert!(history.known_secrets().is_empty());
        assert_eq!(history.reveal(list[0]["id"].as_str().unwrap()), None);
    }

    #[test]
    fn counts_requests_by_field_value_and_source_and_refreshes_the_alias() {
        let mut history = History::default();
        let hit = ("token", "example", "[first]");
        history.record("chat", "first", [hit]);
        let id = history.list()[0]["id"].clone();
        history.record("studio", "second", [hit]);
        history.record("chat", "third", [("password", "example", "[password]")]);
        let fresh = ("token", "example", "[latest]");
        history.record("chat", "latest", [fresh, fresh]);
        let list = history.list();
        assert_eq!(list.as_array().unwrap().len(), 3);
        assert_eq!(list[0]["id"], id);
        assert_eq!(list[0]["count"], 2);
        assert_eq!(list[0]["updatedAt"], "latest");
        assert_eq!(list[0]["replacement"], "[latest]");
        assert_eq!(list[1]["field"], "password");
        assert_eq!(list[2]["source"], "studio");
        assert_eq!(list[2]["count"], 1);
        assert_eq!(history.known_secrets().len(), 2);
    }

    #[test]
    fn bounds_retention_and_work_per_request_without_truncating_values() {
        let mut history = History::default();
        let large = "x".repeat(MAX_VALUE_BYTES + 1);
        history.record(
            "chat",
            "first",
            [("password", large.as_str(), "[password]")],
        );
        assert!(history.known_secrets().is_empty());
        let values: Vec<_> = (0..MAX_ENTRIES).map(|i| format!("value-{i}")).collect();
        history.record(
            "chat",
            "second",
            values
                .iter()
                .map(|v| ("token", v.as_str(), "[token]"))
                .chain(std::iter::once_with(|| {
                    panic!("read beyond the per-request limit")
                })),
        );
        let list = history.list();
        assert_eq!(list.as_array().unwrap().len(), MAX_ENTRIES);
        let oldest = list[MAX_ENTRIES - 1]["id"].as_str().unwrap();
        let displaced = list[MAX_ENTRIES - 2]["id"].as_str().unwrap();
        history.record(
            "chat",
            "third",
            [
                ("token", "new", "[new]"),
                ("token", values.last().unwrap().as_str(), "[updated]"),
            ],
        );
        assert_eq!(history.list()[1]["count"], 2);
        assert!(history.reveal(oldest).is_some());
        assert!(history.reveal(displaced).is_none());
    }
}
