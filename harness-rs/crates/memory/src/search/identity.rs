//! Contact details are exact evidence, not semantic similarity. Two records
//! can legitimately produce identical redacted vectors. Verify the original
//! value locally in authorized fields without storing another identity index.
use std::collections::HashMap;
use worldbase_privacy::{has_unresolved_mask, memory_identifiers};
use worldbase_protocol::types::WorkspaceMemoryEntry as Entry;

#[derive(Default)]
pub struct IdentityQuery {
    blocked: bool,
    identifiers: HashMap<String, String>,
}

fn canonical(value: &str) -> String {
    if let Some((local, domain)) = value.split_once('@') {
        // Do not fold aliases, plus tags, dots or case in the local part.
        return format!("{local}@{}", domain.to_ascii_lowercase());
    }
    let compact = value.replace([' ', '-'], "").to_ascii_uppercase();
    let number = compact.trim_start_matches('+');
    if number.len() == 13 && number.starts_with("861") {
        return number[2..].to_owned();
    }
    compact
}

impl IdentityQuery {
    /// Compare contacts across one desktop request without returning the
    /// identifiers to the host. These indices have no meaning across calls.
    pub fn group_batch<'a>(texts: impl IntoIterator<Item = &'a str>) -> Vec<Vec<usize>> {
        let mut labels = HashMap::new();
        texts
            .into_iter()
            .map(|text| {
                let mut groups = Vec::new();
                if has_unresolved_mask(text) {
                    return groups;
                }
                let mut seen = std::collections::HashSet::new();
                for value in memory_identifiers(text) {
                    let next = labels.len() + 1;
                    let group = *labels.entry(canonical(&value)).or_insert(next);
                    if seen.insert(group) {
                        groups.push(group);
                    }
                }
                groups
            })
            .collect()
    }

    pub fn new(query: &str) -> Self {
        if has_unresolved_mask(query) {
            return Self {
                blocked: true,
                ..Self::default()
            };
        }
        let mut identifiers = HashMap::new();
        for value in memory_identifiers(query) {
            identifiers.entry(canonical(&value)).or_insert(value);
            if identifiers.len() > 32 {
                break;
            }
        }
        Self {
            blocked: identifiers.len() > 32,
            identifiers,
        }
    }

    pub fn blocked(&self) -> bool {
        self.blocked
    }

    pub fn local_only(&self) -> bool {
        self.blocked || !self.identifiers.is_empty()
    }

    pub(super) fn prefilter(&self, bind: &mut impl FnMut(String) -> String) -> String {
        // A coarse SQL predicate *before* the shortlist. The Rust comparison
        // below is mandatory: a substring, a domain or an untrusted source
        // field is not evidence. Normalize only for this comparison.
        let text = "replace(replace(lower(e.title || ' ' || e.summary || ' ' || e.tags_json ||
                     ' ' || coalesce(e.details,'') || ' ' || coalesce(e.source_text,'')), ' ', ''), '-', '')";
        let needles = self
            .identifiers
            .keys()
            .map(|v| v.to_ascii_lowercase().replace('-', ""))
            .collect::<Vec<_>>();
        let values = bind(serde_json::json!(needles).to_string());
        format!(
            "EXISTS(SELECT 1 FROM json_each({values}) needle WHERE instr({text},needle.value)>0)"
        )
    }

    pub fn matches(&self, entry: &Entry) -> bool {
        !self.blocked && (self.identifiers.is_empty() || !self.matched_terms(entry).is_empty())
    }

    fn fields(entry: &Entry) -> impl Iterator<Item = &String> {
        [&entry.summary, &entry.title]
            .into_iter()
            .chain(entry.tags.iter())
            .chain(entry.details.iter())
            .chain(entry.source_text.iter())
    }

    pub fn contains_identifier(entry: &Entry) -> bool {
        Self::fields(entry).any(|s| !memory_identifiers(s).is_empty())
    }

    /// Preserve the spelling supplied by the user for the chat redactor.
    /// A formatted number and the same number without separators have
    /// different request tags. Link them even for hits in tags or long text.
    pub fn matched_terms(&self, entry: &Entry) -> Vec<&str> {
        let mut matches = Vec::new();
        if self.blocked || self.identifiers.is_empty() {
            return matches;
        }
        for field in Self::fields(entry) {
            for raw in memory_identifiers(field) {
                if let Some(term) = self.identifiers.get(&canonical(&raw)) {
                    if !matches.contains(&term.as_str()) {
                        matches.push(term.as_str());
                    }
                    if matches.len() == self.identifiers.len() {
                        return matches;
                    }
                }
            }
        }
        matches
    }
}
