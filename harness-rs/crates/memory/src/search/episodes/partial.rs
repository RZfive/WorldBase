//! Old relays sometimes persisted a long answer with a masked path on
//! one line. A complete, unrelated section can remain searchable. Never
//! index a mask, join sentences across one, or recover an uncertain value.
use regex::Regex;
use std::{
    ops::{Deref, Range},
    sync::LazyLock,
};
use worldbase_privacy::{has_unresolved_mask, Redactor};

pub(super) struct Passage {
    pub(super) original: String,
    visible: Range<usize>,
}

impl Deref for Passage {
    type Target = str;
    fn deref(&self) -> &str {
        &self.original[self.visible.clone()]
    }
}

impl Passage {
    pub(super) fn as_str(&self) -> &str {
        self
    }

    pub(super) fn partial(&self) -> bool {
        self.visible.len() != self.original.len()
    }

    pub(super) fn new(original: String, assistant: bool) -> Option<Self> {
        let visible = if !has_unresolved_mask(&original) {
            0..original.len()
        } else if assistant {
            block(&original)?
        } else {
            return None;
        };
        Some(Self { original, visible })
    }
}

fn block(text: &str) -> Option<Range<usize>> {
    // An explicit, generic mask in a log cannot provide an identity.
    // Broken markers, session aliases and mixed-in secrets stay excluded.
    static COMPLETE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\[REDACTED(?:_[a-z]{1,24})?\]").unwrap());
    if !text.contains('\n')
        || has_unresolved_mask(&COMPLETE.replace_all(text, " "))
        || Redactor::default().mask(&mut text.to_owned())
    {
        return None;
    }
    let mut best = 0..0;
    let mut start = 0;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let end = offset + line.len();
        if has_unresolved_mask(line) {
            if offset - start > best.len() {
                best = start..offset
            }
            start = end;
        }
        offset = end;
    }
    if offset - start > best.len() {
        best = start..offset
    }
    let value = text[best.clone()].trim();
    if value.chars().take(80).count() < 80
        || has_unresolved_mask(value)
        || !super::evidence_features(value).0
        || Redactor::default().mask(&mut value.to_owned())
    {
        return None;
    }
    Some(best)
}

#[cfg(test)]
mod tests {
    use super::*;
    const CHECK:&str="Checks passed. The regression was caused by a stale lock. The final fix uses a fresh transaction on each write.";
    #[test]
    fn generic_marker_is_a_hard_boundary_not_an_identity() {
        let body =
            format!("draft\nstored at [REDACTED_path]/draft\n{CHECK}\ntrace [REDACTED]\nappendix");
        let answer = Passage::new(body.clone(), true).unwrap();
        assert!(answer.partial());
        assert_eq!(answer.trim(), CHECK);
        assert_eq!(answer.original, body);
        assert!(Passage::new(body, false).is_none());
        for text in [
            format!("{CHECK}\n[WB_token_abcdef1234567890_1]"),
            format!("[REDACTED_phone\n{CHECK}"),
            format!("{CHECK}\n[REDACTED] someone@example.org"),
            format!("-----BEGIN PRIVATE KEY-----\n[REDACTED]\n{CHECK}\n-----END PRIVATE KEY-----"),
            format!("test [REDACTED] {CHECK}"),
            "not enough evidence\n[REDACTED]".into(),
        ] {
            assert!(Passage::new(text, true).is_none());
        }
    }
    #[test]
    fn live_excerpt_requires_the_original_user_and_a_safe_answer() {
        let db = crate::Store::open(std::path::Path::new(":memory:")).unwrap();
        db.ensure_conversation("test", "test", None).unwrap();
        db.update_conversation_metadata("test", None, Some(true), None)
            .unwrap();
        let write = |role: &str, text: &str| {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO messages(conversation_id,role,content,created_at)
                VALUES('test',?1,?2,'')",
                [role, text],
            )
            .unwrap();
            conn.last_insert_rowid()
        };
        let request = write("user", "Review storage health");
        write("assistant", &format!("Path [REDACTED]\n{CHECK}"));
        let hits = db.recall_episodes(None, "stale lock", 8).unwrap();
        assert!(hits.results[0].anchor.partial);
        assert_eq!(hits.results[0].anchor.snippet, CHECK);
        assert!(!serde_json::to_string(&hits).unwrap().contains("REDACTED"));
        db.update_message_content(request, "secret [REDACTED]")
            .unwrap();
        assert_eq!(
            db.recall_episodes(None, "stale lock", 8)
                .unwrap()
                .result_count,
            0
        );
    }
}
