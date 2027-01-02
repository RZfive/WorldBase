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
    labels: Vec<String>,
}

/// Quoted contact labels are a separate, local lookup. Merely mentioning
/// "email", an output format or a quoted passage does not select this path.
fn requested_labels(query: &str) -> Vec<String> {
    use regex::Regex;
    use std::sync::LazyLock;
    if !query.contains(['「', '『', '“', '"']) {
        return Vec::new();
    }
    static LABEL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"[「『“"]([^"“”「」『』\r\n]{1,64})[」』”"]"#).unwrap());
    static BEFORE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:e-?mail(?: address(?:es)?)?|phone(?: numbers?)?|contact details?)\s+(?:for|of)\s*$").unwrap()
    });
    static AFTER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^\s*(?:(?:['’]s)?\s*(?:e-?mail|phone|contact|mobile)\b|(?:的\p{Han}{0,10})?(?:电话|手机号|邮箱|电子邮件|电邮|联系方式))").unwrap()
    });
    static JOIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^\s*(?:[,、，]\s*)?(?:和|与|及|或者|或|and|or)?\s*$").unwrap()
    });
    let mut labels = Vec::new();
    let mut group = Vec::new();
    let mut start = 0;
    let mut linked = false;
    for parts in LABEL.captures_iter(query).take(64) {
        let m = parts.get(0).unwrap();
        let label = parts[1].trim();
        if !JOIN.is_match(&query[start..m.start()]) {
            group.clear();
            linked = false;
        }
        start = m.end();
        if label.is_empty() || !label.chars().any(char::is_alphanumeric) {
            group.clear();
            linked = false;
            continue;
        }
        group.push((m.start(), label.to_ascii_lowercase()));
        linked |= BEFORE.is_match(&query[..group[0].0]) || AFTER.is_match(&query[start..]);
        if linked {
            labels.extend(group.drain(..).map(|(_, label)| label));
        }
    }
    labels
}

fn has_label(field: &str, labels: &[String]) -> bool {
    // An address local part is not a person's name. Nor should "Ann" match
    // "Anne", or a short quoted tag select its longer sibling.
    let mut text = field.to_owned();
    let values = memory_identifiers(field);
    if values.len() > 32 {
        return false;
    }
    for value in values {
        text = text.replace(&value, " ");
    }
    text.make_ascii_lowercase();
    labels.iter().any(|label| {
        text.match_indices(label).any(|(offset, _)| {
            let before = &text[..offset];
            let after = &text[offset + label.len()..];
            if before.ends_with(['「', '『', '“', '"']) {
                return after.starts_with(['」', '』', '”', '"']);
            }
            let word = |c: char| c.is_alphanumeric() || matches!(c, '_' | '-');
            !before.ends_with(word)
                && (!after.starts_with(word)
                    || after.starts_with('的')
                    || ["邮箱", "电话", "手机号"]
                        .iter()
                        .any(|k| after.starts_with(k)))
        })
    })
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
            labels: Vec::new(),
        }
    }

    /// A quoted contact lookup is meaningful for structured records only.
    /// Transcript searches continue to require the actual identifier to
    /// select a byte range. A label never becomes a substitution token.
    pub fn for_memory(query: &str) -> Self {
        let mut identity = Self::new(query);
        if !identity.local_only() {
            identity.labels = requested_labels(query);
            identity.blocked = identity.labels.len() > 32;
        }
        identity
    }

    pub fn blocked(&self) -> bool {
        self.blocked
    }

    pub fn local_only(&self) -> bool {
        self.blocked || !self.identifiers.is_empty() || !self.labels.is_empty()
    }

    pub(crate) fn compact_needles(&self) -> Vec<String> {
        self.identifiers
            .keys()
            .chain(&self.labels)
            .map(|v| v.to_ascii_lowercase().replace('-', ""))
            .collect()
    }

    pub(super) fn prefilter(&self, bind: &mut impl FnMut(String) -> String) -> String {
        // A coarse SQL predicate *before* the shortlist. The Rust comparison
        // below is mandatory: a substring, a domain or an untrusted source
        // field is not evidence. Normalize only for this comparison.
        let text = "replace(replace(lower(e.title || ' ' || e.summary || ' ' || e.tags_json ||
                     ' ' || coalesce(e.details,'') || ' ' || coalesce(e.source_text,'')), ' ', ''), '-', '')";
        let needles = self.compact_needles();
        let values = bind(serde_json::json!(needles).to_string());
        format!(
            "EXISTS(SELECT 1 FROM json_each({values}) needle WHERE instr({text},needle.value)>0)"
        )
    }

    pub fn matches(&self, entry: &Entry) -> bool {
        !self.blocked
            && (self.identifiers.is_empty() || !self.matched_terms(entry).is_empty())
            && (self.labels.is_empty() || Self::fields(entry).any(|s| has_label(s, &self.labels)))
    }

    pub(super) fn matches_text(&self, text: &str) -> bool {
        !self.blocked
            && (self.identifiers.is_empty()
                || memory_identifiers(text)
                    .into_iter()
                    .any(|s| self.identifiers.contains_key(&canonical(&s))))
    }

    pub(crate) fn first_match(&self, text: &str) -> Option<usize> {
        if self.blocked || self.identifiers.is_empty() {
            return None;
        }
        worldbase_privacy::memory_identifier_spans(text)
            .into_iter()
            .find_map(|(start, s)| {
                self.identifiers
                    .contains_key(&canonical(s))
                    .then_some(start)
            })
    }

    pub(super) fn query_spellings(&self, text: &str) -> Vec<String> {
        memory_identifiers(text)
            .into_iter()
            .filter_map(|s| self.identifiers.get(&canonical(&s)).cloned())
            .collect()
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
