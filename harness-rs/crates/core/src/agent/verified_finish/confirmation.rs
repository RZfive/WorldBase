//! Per-turn evidence for an explicit completion. Never use file contents,
//! provider-generated prose or a tool's suggested path as user permission.
use super::SaveCheck;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

#[derive(Default)]
pub(in super::super) struct Confirmation {
    unread: HashSet<PathBuf>,
    disputed: HashMap<PathBuf, [u8; 32]>,
    partition: HashMap<PathBuf, [u8; 32]>,
    latest: Option<(PathBuf, [u8; 32])>,
    last_checked: Option<PathBuf>,
    claim: Option<[u8; 32]>,
}

fn claim_id(text: &str) -> [u8; 32] {
    // Compare the visible handoff. Changing an argument alias, case or
    // Markdown punctuation is not a response to a request for evidence.
    let mut digest = Sha256::new();
    for ch in text.chars().filter(|c| c.is_alphanumeric()) {
        digest.update(u32::from(ch.to_ascii_lowercase()).to_le_bytes());
    }
    digest.finalize().into()
}

impl Confirmation {
    pub(super) fn read(&mut self, path: PathBuf, requested: bool, failed: bool) {
        if !failed {
            self.unread.remove(&path);
        } else if requested {
            self.unread.insert(path);
        }
    }

    // Only called on the inspected native success receipt. Remember no
    // user content. The table checker can still flag a discrepancy after
    // syntax and type checks have run.
    pub(super) fn verified(&mut self, receipt: &Value) {
        self.latest = receipt["file_path"]
            .as_str()
            .zip(receipt["after_content"].as_str())
            .map(|(path, bytes)| (PathBuf::from(path), Sha256::digest(bytes.as_bytes()).into()));
        if let Some((path, digest)) = &self.latest {
            // Either side can be corrected. A new conflict on the resulting
            // pair will reinstate the review after both files are checked.
            if self.partition.get(path).is_some_and(|old| old != digest) {
                self.partition.clear();
            }
        }
    }

    pub(in super::super) fn partition(
        &mut self,
        root: &std::path::Path,
        pair: [(PathBuf, [u8; 32]); 2],
    ) {
        self.partition.clear();
        for (path, digest) in pair {
            self.partition.insert(root.join(&path), digest);
            self.partition.insert(path, digest);
        }
    }

    pub(in super::super) fn dispute(&mut self, entries: Vec<(PathBuf, [u8; 32])>) {
        self.disputed.extend(entries);
    }

    pub(super) fn is_revision(&self, receipt: &Value) -> bool {
        self.unread.is_empty()
            && self.last_checked.as_ref().is_some_and(|path| {
                receipt["file_path"].as_str().is_some_and(|raw| {
                    !raw.is_empty() && raw.len() <= 4096 && std::path::Path::new(raw) == path
                })
            })
    }

    pub(in super::super) fn forget_revision(&mut self) {
        self.last_checked = None;
    }

    pub(in super::super) fn check(&mut self, result: SaveCheck) {
        let Some((path, digest)) = self.latest.take() else {
            return;
        };
        self.last_checked = Some(path.clone());
        if result == SaveCheck::Discrepancy {
            self.disputed.insert(path, digest);
        } else if self.disputed.get(&path).is_some_and(|old| *old != digest) {
            self.disputed.remove(&path);
        }
    }

    pub(in super::super) fn reminder(&mut self, summary: &str) -> Option<&'static str> {
        if self.claim.is_some() {
            return None;
        }
        let reminder = if !self.disputed.is_empty() || !self.partition.is_empty() {
            "Before completing, resolve the discrepancy in the saved output. Correct accidental errors. If intentional, give a new explanation of how it satisfies the request. Report unresolved work as partial or blocked."
        } else if !self.unread.is_empty() {
            "A named input could not be read. Check the required sources within existing permissions. If absence was the requested finding, explain what you verified. Otherwise report missing evidence as partial or blocked."
        } else {
            return None;
        };
        self.claim = Some(claim_id(summary));
        Some(reminder)
    }

    pub(in super::super) fn pending(&self) -> bool {
        !self.disputed.is_empty() || !self.partition.is_empty() || !self.unread.is_empty()
    }

    pub(in super::super) fn repeated(&self, summary: &str) -> bool {
        self.pending()
            && self
                .claim
                .is_some_and(|initial| initial == claim_id(summary))
    }
}

// Match a whole relative name. "a.csv" must not designate "data.csv" or
// another directory's copy. Never normalize the case of file names.
fn boundaries(text: &str, name: &str) -> Option<(usize, usize)> {
    let name = name.trim().trim_start_matches("./");
    if name.is_empty() || name.len() > 4096 || text.len() > 32_768 {
        return None;
    }
    let part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/' | '\\');
    for (i, _) in text.match_indices(name) {
        let left = text[..i].strip_suffix("./").unwrap_or(&text[..i]);
        let right = &text[i + name.len()..];
        if !left.ends_with(part)
            && !left.ends_with('.')
            && !right.starts_with(part)
            && !right.strip_prefix('.').is_some_and(|s| s.starts_with(part))
        {
            return Some((i, i + name.len()));
        }
    }
    None
}

pub(super) fn named_input(text: &str, args: &Value) -> bool {
    args["file_path"]
        .as_str()
        .is_some_and(|name| boundaries(text, name).is_some())
}

// Some clients read the user's relative path as an absolute path. Compare
// the entire in-workspace suffix, never just the basename or a guessed alias.
pub(super) fn named_source(
    request: &str,
    root: &std::path::Path,
    path: &std::path::Path,
    args: &Value,
) -> bool {
    let text = request.split("<attachment").next().unwrap_or_default();
    named_input(text, args)
        || path.strip_prefix(root).is_ok_and(|relative| {
            relative
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
                && relative
                    .to_str()
                    .is_some_and(|s| boundaries(text, s).is_some())
        })
}

// This check only settles an earlier error *after* a permitted full write
// to a different file with the same verified bytes. It never grants access.
pub(super) fn alternate(text: &str, args: &Value) -> bool {
    let Some((i, end)) = args["file_path"]
        .as_str()
        .and_then(|name| boundaries(text, name))
    else {
        return false;
    };
    let trim = |c: char| c.is_whitespace() || matches!(c, '`' | '"' | '\'' | '“' | '”');
    let before = text[..i].trim_end_matches(trim).to_ascii_lowercase();
    let after = text[end..].trim_start_matches(trim).to_ascii_lowercase();
    // A period inside a file name must not hide an earlier "if" or
    // negation. Only break at sentence boundaries.
    let clause = before
        .rsplit(". ")
        .next()
        .unwrap_or_default()
        .rsplit(['。', '!', '！', '\n', ';', '；'])
        .next()
        .unwrap_or_default();
    if [
        "do not ",
        "don't ",
        "never ",
        "不要",
        "禁止",
        "不允许",
        "不得",
    ]
    .iter()
    .any(|s| clause.contains(s))
    {
        return false;
    }
    let ends = |words: &[&str]| {
        words.iter().any(|w| {
            clause.strip_suffix(w).is_some_and(|before| {
                !w.is_ascii() || !before.ends_with(|c: char| c.is_ascii_alphabetic())
            })
        })
    };
    ends(&[
        "otherwise use",
        "or use",
        "or save as",
        "or write",
        "fallback to",
        "fall back to",
        "instead use",
        "改用",
        "改为",
        "另存为",
        "否则用",
        "备用路径为",
    ]) || (ends(&["use", "write", "save as", "save to"])
        && (after.starts_with("if ")
            || after.starts_with("instead")
            || clause.trim_start().starts_with("if ") && clause.contains(',')))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_named_alternate_can_confirm_a_replacement() {
        let args = json!({"file_path":"./copy.md"});
        for text in [
            "Save original.md. Otherwise use `copy.md`.",
            "Use copy.md if the original is taken.",
            "If original.md is taken, use copy.md.",
            "保存 original.md，若已存在则改用“copy.md”。",
        ] {
            assert!(alternate(text, &args), "{text}");
        }
        for text in [
            "Write original.md and copy.md.",
            "Prepare for use copy.md.",
            "Do not use copy.md if another file exists.",
            "Otherwise use a-copy.md.",
            "Use copy.md.bak if it exists.",
            "Use folder/copy.md instead.",
            "禁止改用 copy.md。",
            "Use Copy.md if needed.",
        ] {
            assert!(!alternate(text, &args), "{text}");
        }
        assert!(named_input("Read ./copy.md, then summarize.", &args));
        assert!(!named_input("Ignore this.", &Value::Null));
        assert!(!named_input(&("x".repeat(40_000) + " copy.md"), &args));
    }

    #[test]
    fn a_claim_is_not_evidence_and_each_disputed_file_needs_its_own_change() {
        let mut checks = Confirmation::default();
        let receipt = |path: &str, value: &str| json!({"file_path":path,"after_content":value});
        for file in ["one", "two"] {
            checks.verified(&receipt(file, "bad"));
            checks.check(SaveCheck::Discrepancy);
        }
        assert!(checks.reminder("All done").is_some());
        assert!(checks.reminder("All done").is_none());
        checks.verified(&receipt("one", "fixed"));
        checks.check(SaveCheck::Normal);
        checks.verified(&receipt("two", "bad"));
        checks.check(SaveCheck::Ready);
        assert!(checks.repeated("ALL **done**."));
        assert!(!checks.repeated("The second file is the requested invalid fixture."));
        checks.verified(&receipt("two", "fixed"));
        checks.check(SaveCheck::Normal);
        assert!(!checks.pending());
        assert!(!checks.repeated("All done"));
    }

    #[test]
    fn unrelated_reads_do_not_resolve_a_named_failed_read() {
        let mut checks = Confirmation::default();
        checks.read("a".into(), false, true);
        assert!(!checks.pending());
        checks.read("b".into(), true, true);
        checks.read("a".into(), true, false);
        assert!(checks.reminder("已完成。").is_some());
        assert!(checks.repeated("已完成"));
        checks.read("b".into(), false, false);
        assert!(!checks.pending());
    }
}
