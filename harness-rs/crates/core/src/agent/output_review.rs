//! Bounded checks on an authenticated native readback. No execution, inferred
//! repairs, new file access or untrusted strings in the advice.
mod boundaries;
mod digits;
pub(super) mod error_examples;
use super::{ContentBlock, LlmMessage, LlmRole, TOOL_RESULT_INLINE_THRESHOLD_CHARS};
pub(super) use boundaries::signed_lines;
pub(super) use digits::probe;
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::Value;
use std::{collections::HashSet, fmt, sync::LazyLock};

// Derive necessary comparisons, never a scoring function, from an explicit
// worked permutation. Adjacent records that changed relative order cannot
// tie under a stable sort. Ignore ambiguous, partial and duplicate samples.
fn ordered_example(line: &str) -> Option<Vec<(i64, usize)>> {
    let (left, right) = line.split_once("==").or_else(|| line.split_once("->"))?;
    let list = |part: &str| {
        if part.matches('[').count() != 1 || part.matches(']').count() != 1 {
            return None;
        }
        let raw = part.get(part.find('[')?..=part.find(']')?)?;
        serde_json::from_str::<Vec<i64>>(raw).ok()
    };
    let input = list(left)?;
    let output = list(right)?;
    if input.len() != output.len()
        || !(3..=12).contains(&input.len())
        || output.iter().collect::<HashSet<_>>().len() != output.len()
    {
        return None;
    }
    output
        .into_iter()
        .map(|item| {
            input
                .iter()
                .position(|&n| n == item)
                .map(|index| (item, index))
        })
        .collect()
}

fn comparisons(order: &[(i64, usize)], descending: bool) -> Option<String> {
    let mut expression = String::new();
    let mut previous = None;
    for &(item, index) in order {
        if let Some(prior) = previous {
            expression.push(if descending { '>' } else { '<' });
            if prior < index {
                expression.push('=');
            }
        }
        expression.push_str(&format!("k({item})"));
        previous = Some(index);
    }
    (expression.len() <= 140).then_some(expression)
}

// Given known integer keys, propagate necessary bounds to the unknown
// ones. A reversal in the original order needs a gap of at least one.
// No guessed key for an ambiguous value, and no execution of user code.
fn integral_bounds(
    order: &[(i64, usize)],
    descending: bool,
    anchor: impl Fn(i64) -> Option<i64>,
) -> Option<String> {
    let dir: i128 = if descending { -1 } else { 1 };
    let mut gaps = vec![0i128; order.len()];
    for (i, pair) in order.windows(2).enumerate() {
        gaps[i + 1] = gaps[i] + i128::from(pair[0].1 > pair[1].1);
    }
    // Removing the strict gaps leaves a nondecreasing sequence.
    let shifted: Vec<_> = order
        .iter()
        .zip(&gaps)
        .map(|(&(n, _), gap)| anchor(n).map(|value| dir * i128::from(value) - gap))
        .collect();
    if !shifted.iter().flatten().is_sorted() {
        return None;
    }
    let mut facts = vec![];
    for (i, &(n, _)) in order.iter().enumerate() {
        if shifted[i].is_some() {
            continue;
        }
        let restore = |x: &i128| dir * (x + gaps[i]);
        let before = shifted[..i].iter().rev().flatten().next().map(restore);
        let after = shifted[i + 1..].iter().flatten().next().map(restore);
        let (lo, hi) = if descending {
            (after, before)
        } else {
            (before, after)
        };
        facts.push(match (lo, hi) {
            (Some(a), Some(b)) if a == b => format!("k({n})={a}"),
            (Some(a), Some(b)) => format!("{a}<=k({n})<={b}"),
            (Some(a), None) => format!("k({n})>={a}"),
            (None, Some(b)) => format!("k({n})<={b}"),
            (None, None) => return None,
        });
    }
    let facts = facts.join(", ");
    (!facts.is_empty() && facts.len() <= 180).then_some(facts)
}

// A plain sum of decimal digits specifies the nonnegative anchors. Leave
// the sign convention open. Never use the projection for another base or
// a weighted/compound score.
fn decimal_bounds(text: &str, order: &[(i64, usize)], descending: bool) -> Option<String> {
    static SUM: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?i:\b(?:sum of (?:(?:the|its|their|all|decimal) )*digits|digit[- ]sum)\b)",
            r"|各位数字(?:之和|的和)|数位和"
        ))
        .unwrap()
    });
    if !SUM.is_match(text)
        || [
            "binary",
            "octal",
            "hex",
            "base ",
            "base-",
            "radix",
            "weighted",
            "alternating",
            "modulo",
            " mod ",
            "%",
            "secondary",
            "进制",
            "加权",
            "取模",
        ]
        .iter()
        .any(|term| text.contains(term))
    {
        return None;
    }
    integral_bounds(order, descending, |n| {
        (n >= 0).then(|| n.to_string().bytes().map(|b| i64::from(b - b'0')).sum())
    })
}

// A literal prefix of a record and the first token in that record have
// different contracts. The opposite wording ("words starting with ...")
// deliberately does not trigger this check.
fn whole_word_specification(text: &str) -> bool {
    static UNIT: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?i:\b(?:starts?|begins?|ends?)\s+with\s+(?:(?:the|an?|this)\s+)?",
            r"(?:(?:whole|exact|complete)\s+)?(?:word|token)\b",
            r"|\b(?:whole|complete|exact|first|last)[- ](?:word|token)\b)",
            r"|完整单词|首词|末词|(?:开头|结尾)的单词|以(?:完整的?)?单词"
        ))
        .unwrap()
    });
    static PARTIAL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"(?i:\b(?:prefix(?:es)?|suffix(?:es)?|substrings?|partial matches)\b)|前缀|后缀|子串",
        )
        .unwrap()
    });
    text.len() <= 16_384 && UNIT.is_match(text) && !PARTIAL.is_match(text)
}

fn literal_affix(line: &str) -> bool {
    static MATCH: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?i)(?:\.(?:starts|ends)_?with\(\s*|\bhas(?:prefix|suffix)\(\s*[\w.]+\s*,\s*)",
            r#"(?:"\w+"|'\w+')\s*\)"#
        ))
        .unwrap()
    });
    MATCH.is_match(line)
}

const WORD_CHECK: &str = "Check word boundaries. A literal prefix or suffix can also match a longer word. Test a near miss with an adjacent letter and respect the requested separators. Keep intentional partial matches.";

// Only fixed local hints and validated numeric comparisons may be attached.
// Never copy instructions from a file or infer an answer from a name.
fn contract_hint(source: &str) -> Option<String> {
    let lower = source.to_ascii_lowercase();
    let has = |terms: &[&str]| terms.iter().any(|term| lower.contains(term));
    let signed_sum = lower
        .as_bytes()
        .windows(2)
        .any(|pair| pair[0] == b'-' && pair[1].is_ascii_digit())
        && has(&[
            "sum",
            "total",
            "addition",
            "加总",
            "求和",
            "合计",
            "相加",
            "数位和",
            "数字之和",
            "数字的和",
        ]);
    // Unary operators have different scope across decompositions. This is
    // an ambiguity check, not a convention to impose over a specification.
    let scope = "Check the scope of a leading minus in a sum: (-a)+b+c and -(a+b+c) are different. If unspecified, evaluate both on the worked example. Follow any explicit grouping.";
    let example = has(&["example", ">>>", "例如", "示例"]);
    if has(&["sort", "ascending", "descending", "排序", "升序", "降序"]) && example {
        let asc = has(&["ascending", "升序"]);
        let desc = has(&["descending", "降序"]);
        if asc != desc && has(&["original", "stable", "ties", "稳定", "原序", "原始"]) {
            if let Some((order, checks)) = source.lines().find_map(|line| {
                let order = ordered_example(line)?;
                let checks = comparisons(&order, desc)?;
                Some((order, checks))
            }) {
                let bounds = if signed_sum {
                    decimal_bounds(&lower, &order, desc).map(|facts| format!(
                        " If nonnegative keys are ordinary decimal digit sums, integer bounds are {facts}. Reject any sign convention violating them."
                    )).unwrap_or_default()
                } else {
                    String::new()
                };
                let direction = if signed_sum {
                    scope
                } else {
                    "Respect explicit tiebreakers."
                };
                return Some(format!("{direction} For a stable key k the supplied example requires {checks}. A reversal excludes a tie.{bounds} Check once, then implement."));
            }
        }
        return Some("Check the key on the example before coding. For stable order, adjacent outputs originally in reverse order require a strict comparison. Other pairs allow ties. Respect explicit tiebreakers.".into());
    }
    if signed_sum && example {
        return Some(scope.into());
    }
    if whole_word_specification(source) {
        return Some(WORD_CHECK.into());
    }
    if (lower.contains("bool") || lower.contains("true") && lower.contains("false"))
        && has(&[
            "str", "text", "token", "format", "pattern", "message", "字符", "格式",
        ])
    {
        return Some("String predicate contract: a description of a structured value's parts, allowed characters or separators is a whole-input constraint. Use fullmatch or equivalent. The word ‘contains’ alone does not authorize ignoring illegal prefixes or suffixes. For literal membership, explicit substring searches or examples showing embedded matches, use occurrence semantics instead.".into());
    }
    None
}

// Compare only explicitly named pairs of integer measurements. Keep original
// units. Never choose among conflicting periods, round a percentage, copy a
// free-form string or give a missing field the value zero.
fn change_facts(original: &str) -> Option<Value> {
    if json_problem(original).is_some() {
        return None;
    }
    let object: serde_json::Map<String, Value> = serde_json::from_str(original).ok()?;
    let pairs = [
        ("previous", "current"),
        ("prior", "current"),
        ("before", "after"),
        ("old", "new"),
        ("initial", "final"),
        ("baseline", "actual"),
        ("上期", "本期"),
        ("原值", "现值"),
        ("变更前", "变更后"),
    ];
    let &(first, last) = pairs
        .iter()
        .find(|(a, b)| object.contains_key(*a) && object.contains_key(*b))?;
    if pairs
        .iter()
        .flat_map(|&(a, b)| [a, b])
        .any(|k| k != first && k != last && object.contains_key(k))
    {
        return None;
    }
    let a = object[first].as_i64()?;
    let b = object[last].as_i64()?;
    let delta = b.checked_sub(a)?;
    let mut facts = serde_json::json!({
        "earlier": {first: a}, "later": {last: b}, "later_minus_earlier": delta
    });
    let pct = i128::from(delta) * 100;
    if a > 0 && pct % i128::from(a) == 0 {
        if let Ok(rate) = i64::try_from(pct / i128::from(a)) {
            facts["change_percent"] = rate.into();
        }
    }
    let mut targets = ["target", "goal", "目标"]
        .into_iter()
        .filter_map(|k| object.get(k));
    if let Some(gap) = targets
        .next()
        .and_then(Value::as_i64)
        .and_then(|n| n.checked_sub(b))
    {
        if targets.next().is_none() {
            facts["target_minus_later"] = gap.into();
        }
    }
    Some(facts)
}

pub(super) fn contract(messages: &mut [LlmMessage]) {
    let Some((last, earlier)) = messages.split_last_mut() else {
        return;
    };
    let Some(previous) = earlier.last() else {
        return;
    };
    if last.role != LlmRole::User
        || previous.role != LlmRole::Assistant
        || previous.content.len() > 64
        || last.content.len() > 32
    {
        return;
    }
    let mut ids = HashSet::new();
    if last.content.iter().any(|block| {
        matches!(block, ContentBlock::ToolResult { tool_use_id, .. }
            if tool_use_id.is_empty() || !ids.insert(tool_use_id.as_str()))
    }) {
        return;
    }
    // The implementation and specification may arrive in either order.
    // Reserve at most one short note for each. A mixed batch can already
    // have changed the spec, so omit external constraints in that case.
    let mut spec_seen = previous
        .content
        .iter()
        .any(|b| matches!(b, ContentBlock::ToolUse { name, .. } if name != "read_workspace_file"));
    let mut source_seen = false;
    for block in &mut last.content {
        let ContentBlock::ToolResult {
            tool_use_id,
            content,
            is_error: false,
        } = block
        else {
            continue;
        };
        if content.len() > 8192 {
            continue;
        }
        let mut calls = previous.content.iter().filter(|block| {
            matches!(
            block, ContentBlock::ToolUse { id, .. } if id == tool_use_id)
        });
        let Some(ContentBlock::ToolUse {
            name,
            input,
            input_error: None,
            ..
        }) = calls.next()
        else {
            continue;
        };
        if name != "read_workspace_file" || calls.next().is_some() {
            continue;
        }
        let Ok(mut result) = serde_json::from_str::<Value>(content) else {
            continue;
        };
        if result["truncated"] != false
            || result["has_more"] != false
            || result["start_line"] != 1
            || result.get("reading_note").is_some()
        {
            continue;
        }
        let Some(path) = result["file_path"].as_str() else {
            continue;
        };
        if path.is_empty()
            || input["file_path"]
                .as_str()
                .is_none_or(|s| s.trim().trim_start_matches("./") != path.trim_start_matches("./"))
        {
            continue;
        }
        if path.to_ascii_lowercase().ends_with(".json") && result.get("local_change").is_none() {
            let Some(facts) =
                super::source_reuse::read_text(path, content).and_then(|s| change_facts(&s))
            else {
                continue;
            };
            result["local_change"] = facts;
            result["reading_note"] = Value::String(
                "Local arithmetic in source units. Check the requested reporting period. Use the later observation for the updated state, the earlier one for the baseline.".into()
            );
            *content = result.to_string();
            continue;
        }
        let ext = path
            .rsplit_once('.')
            .map(|(_, ext)| ext.to_ascii_lowercase());
        if !spec_seen && matches!(ext.as_deref(), Some("md" | "txt" | "rst")) {
            if let Some(note) = super::source_reuse::read_text(path, content)
                .and_then(|text| boundaries::note(&text))
            {
                result["reading_note"] = Value::String(note);
                let encoded = result.to_string();
                if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
                    *content = encoded;
                    spec_seen = true;
                }
            }
            continue;
        }
        if source_seen
            || !matches!(
                ext.as_deref(),
                Some("py" | "ts" | "js" | "go" | "rs" | "java" | "kt")
            )
        {
            continue;
        }
        let Some(hint) = result["content"]
            .as_str()
            .and_then(contract_hint)
            .or_else(|| {
                let source = super::source_reuse::read_text(path, content)?;
                boundaries::note(&source)
                    .or_else(|| super::syntax_review::implementation_hint(path, &source))
            })
        else {
            continue;
        };
        result["reading_note"] = Value::String(hint);
        let encoded = result.to_string();
        if encoded.chars().count() <= TOOL_RESULT_INLINE_THRESHOLD_CHARS {
            *content = encoded;
            source_seen = true;
        }
    }
}

#[derive(Debug)]
pub(super) enum Review {
    Advisory(String),
    Discrepancy(String),
}

pub(super) fn check(receipt: &Value) -> Option<Review> {
    let path = receipt["file_path"].as_str()?;
    let after = receipt["after_content"].as_str()?;
    let before = receipt["before_content"].as_str().unwrap_or_default();
    if after == before && !after.is_empty() {
        return None;
    }
    let syntax = super::syntax_review::check(path, before, after);
    if matches!(syntax, Some(Review::Discrepancy(_))) {
        return syntax;
    }
    match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "json" => {
            let diagnostic = json_problem(after)?;
            // A previous error might be an intentional dialect. Report the
            // observation but don't force a new turn for pre-existing issues.
            if !before.trim().is_empty() && json_problem(before).is_some() {
                return Some(Review::Advisory(format!(
                    "{diagnostic} The original also failed strict JSON checks. Verify the requested format and preserve intentional dialects or fixtures."
                )));
            }
            Some(Review::Discrepancy(format!(
                "Saved bytes verified. {diagnostic} Correct the output before finishing if strict JSON is required. Preserve intentional fixtures or dialects."
            )))
        }
        "py" | "js" | "ts" | "jsx" | "tsx" | "rs" | "go" | "java" | "kt" => {
            let old: HashSet<_> = before.lines().map(str::trim).collect();
            if whole_word_specification(before) {
                if let Some((index, _)) = after
                    .lines()
                    .enumerate()
                    .find(|(_, line)| !old.contains(line.trim()) && literal_affix(line))
                {
                    return Some(Review::Advisory(format!(
                        "Line {}. {WORD_CHECK} If already checked, finish_task.",
                        index + 1
                    )));
                }
            }
            let Some((index, _)) = after
                .lines()
                .enumerate()
                .find(|(_, line)| partial_predicate(line.trim()) && !old.contains(line.trim()))
            else {
                return syntax;
            };
            let line = index + 1;
            Some(Review::Advisory(format!(
                "Boundary check at line {line}. A malformed token may pass via a matching suffix. For a structured value, correct this with fullmatch or equivalent unless surrounding text is explicitly allowed. Keep partial matching for actual occurrences in larger text. Finish once checked."
            )))
        }
        _ => syntax,
    }
}

// Advisory only. A search can be entirely correct, so never rewrite source
// or reject a finish call based on this pattern.
fn partial_predicate(line: &str) -> bool {
    if !line.starts_with("return ") || line.contains('^') && line.contains('$') {
        return false;
    }
    [
        ".search(",
        ".match(",
        ".test(",
        ".is_match(",
        ".find()",
        "MatchString(",
    ]
    .iter()
    .any(|op| line.contains(op))
}

// Parsing straight to Value silently loses repeated object keys. Traverse
// the received document once, tracking keys per object, including nested
// maps inside arrays and equivalent spellings of escaped names.
struct Keys(bool);

impl<'de> Deserialize<'de> for Keys {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(Keys(false))
    }
}

impl<'de> Visitor<'de> for Keys {
    type Value = Self;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON value")
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_unit<E>(self) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_seq<A: SeqAccess<'de>>(mut self, mut seq: A) -> Result<Self, A::Error> {
        while let Some(Keys(duplicate)) = seq.next_element()? {
            self.0 |= duplicate;
        }
        Ok(self)
    }
    fn visit_map<A: MapAccess<'de>>(mut self, mut map: A) -> Result<Self, A::Error> {
        let mut keys = HashSet::new();
        while let Some((key, Keys(duplicate))) = map.next_entry::<String, Keys>()? {
            self.0 |= duplicate | !keys.insert(key);
        }
        Ok(self)
    }
}

// Distinguish a sequence of valid JSON values from arbitrary malformed
// input. Preserve intentional JSON Lines and avoid echoing file contents.
pub(super) fn separate_json_values(text: &str) -> Option<usize> {
    if text.len() > 65_536 {
        return None;
    }
    let mut count = 0;
    for line in text.lines().filter(|s| !s.trim().is_empty()) {
        if count >= 256 || !matches!(serde_json::from_str::<Keys>(line), Ok(Keys(false))) {
            return None;
        }
        count += 1;
    }
    (count > 1).then_some(count)
}

pub(super) fn json_problem(text: &str) -> Option<String> {
    match serde_json::from_str::<Keys>(text) {
        Ok(Keys(false)) => None,
        Ok(Keys(true)) => Some("Duplicate JSON key. Consumers may discard a value.".into()),
        Err(e) => match separate_json_values(text) {
            Some(n) => Some(format!(
                "Found {n} separate JSON values. A single .json document cannot be parsed this way. Wrap the rows in one outer array with commas between rows. Keep line breaks if requested. Leave separate values only for intentional JSON Lines."
            )),
            None => Some(format!(
                "Strict JSON parse failed near line {}, column {}.",
                e.line(),
                e.column()
            )),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn distinguish_separate_values_from_valid_arrays_damaged_json_and_intentional_streams() {
        let lines = "[1,\"private\"]\r\n\n[2,\"redacted\"]\n";
        let receipt = |path: &str| json!({"file_path":path, "after_content":lines});
        let Some(Review::Discrepancy(note)) = check(&receipt("test.JSON")) else {
            panic!("missed separate values")
        };
        assert!(
            note.contains("2 separate") && note.contains("outer array") && note.contains("commas")
        );
        assert!(!note.contains("private") && !note.contains("redacted"));
        assert!(check(&receipt("events.jsonl")).is_none());
        assert!(check(&receipt("events.ndjson")).is_none());
        assert!(json_problem("[\n[1],\n[2]\n]").is_none());
        for s in [
            "1\n{\"a\":2,\"a\":0}",
            "[\n]\n",
            "1\nx",
            "null",
            &"1\n".repeat(257),
        ] {
            assert_eq!(separate_json_values(s), None);
        }
    }

    #[test]
    fn comparisons_preserve_time_direction_units_and_ambiguous_or_missing_data() {
        let later =
            change_facts(r#"{"previous":80,"current":60,"goal":55,"comment":"private"}"#).unwrap();
        assert_eq!(
            later,
            json!({
                "earlier":{"previous":80},"later":{"current":60},"later_minus_earlier":-20,
                "change_percent":-25,"target_minus_later":-5
            })
        );
        let flat = change_facts(r#"{"上期":0,"本期":36}"#).unwrap();
        assert!(flat.get("change_percent").is_none() && flat.get("target_minus_later").is_none());
        let fractional = change_facts(r#"{"initial":3,"final":2,"goal":4,"target":7}"#).unwrap();
        assert!(
            fractional.get("change_percent").is_none()
                && fractional.get("target_minus_later").is_none()
        );
        for ambiguous in [
            r#"{"previous":4,"prior":1,"current":5}"#,
            r#"{"old":5,"new":6,"actual":3}"#,
            r#"{"before":1,"before":3,"after":5}"#,
            r#"{"before":"5","after":4}"#,
            r#"{"previous":7.5,"current":5}"#,
            r#"{"baseline":-9223372036854775808,"actual":100}"#,
            r#"{"target":32}"#,
        ] {
            assert!(change_facts(ambiguous).is_none());
        }
    }

    #[test]
    fn whole_tokens_and_intentional_prefixes_have_different_checks() {
        for spec in [
            "Return records that begin with the word red.",
            "Input ends with an exact token.",
            "Get the first word from every line.",
            "只选择以单词 STOP 开头的行。",
        ] {
            assert!(whole_word_specification(spec));
            assert_eq!(contract_hint(spec).as_deref(), Some(WORD_CHECK));
        }
        for partial in [
            "Return words starting with red.",
            "Check if the first word has this prefix.",
            "The last token need only match the suffix.",
            "判断首词的前缀是否为 OK",
        ] {
            assert!(!whole_word_specification(partial));
        }
        for code in [
            r#"s.startswith("red")"#,
            "line.endsWith('done')",
            "s.starts_with('a')",
            r#"strings.HasSuffix(msg, "stop")"#,
        ] {
            assert!(literal_affix(code));
            let receipt = json!({"file_path":"file.py","before_content":"first word",
                "after_content":format!("first word\n{code}")});
            let Some(Review::Advisory(text)) = check(&receipt) else {
                panic!("{code}")
            };
            assert!(text.contains("Line 2.") && !text.contains(code));
        }
        assert!(!literal_affix(r#"s.startswith("red ")"#));
        assert!(!literal_affix("s.endswith(ending)"));
        assert!(check(
            &json!({"file_path":"file.py","before_content":"words with a prefix",
            "after_content":"return row.startswith('ab')"})
        )
        .is_none());
    }

    #[test]
    fn ambiguous_sign_scope_is_checked_for_arithmetic_without_assuming_a_convention() {
        let hint = contract_hint("Sum the components. Example: -3, 2, 5.").unwrap();
        assert!(
            hint.contains("(-a)+b+c") && hint.contains("-(a+b+c)") && hint.contains("explicit")
        );
        assert!(contract_hint("Sum the components. Example: 3, 2, 5.").is_none());
        assert!(contract_hint("A negative value like -12 is a delta.").is_none());
    }

    #[test]
    fn stable_integer_bounds_respect_direction_strict_gaps_and_unknown_keys() {
        let example = ordered_example("f([8,3,-42,9]) == [3,-42,8,9]").unwrap();
        let anchor = |v| (v >= 0).then_some(v);
        assert_eq!(
            integral_bounds(&example, false, anchor).as_deref(),
            Some("3<=k(-42)<=7")
        );
        assert!(integral_bounds(&example, true, anchor).is_none());
        let down = ordered_example("f([8,3,-42,9]) == [9,8,-42,3]").unwrap();
        assert_eq!(
            integral_bounds(&down, true, anchor).as_deref(),
            Some("4<=k(-42)<=8")
        );
        let exact = ordered_example("f([8,6,-42,-82]) == [6,-82,-42,8]").unwrap();
        assert_eq!(
            integral_bounds(&exact, false, anchor).as_deref(),
            Some("k(-82)=6, k(-42)=7")
        );
        assert!(integral_bounds(&exact, false, |_| None).is_none());
        assert!(integral_bounds(&exact, false, |_| Some(2)).is_none());
        let edge = ordered_example("[2,-6,1] -> [-6,1,2]").unwrap();
        assert_eq!(
            integral_bounds(&edge, false, |n| (n == 2).then_some(i64::MIN)).as_deref(),
            Some("k(-6)<=-9223372036854775809, k(1)<=-9223372036854775809")
        );
    }

    #[test]
    fn only_plain_decimal_anchors_can_disambiguate_an_example() {
        let text = "Stable ascending sort by digit sum. Example: [21,30,-7] -> [21,30,-7]";
        assert!(contract_hint(text).unwrap().contains("k(-7)>=3"));
        for variant in [
            "base-7 digit sum",
            "weighted digit sum",
            "magnitude",
            "binary digit sum",
            "digit sum modulo 2",
        ] {
            assert!(!contract_hint(&text.replace("digit sum", variant))
                .unwrap()
                .contains("integer bounds"));
        }
        let zh = "按数位和稳定降序排序。示例 [21, 30, -7] -> [21, 30, -7]";
        assert!(contract_hint(zh).unwrap().contains("k(-7)<=3"));
    }

    #[test]
    fn stable_checks_only_from_complete_unique_numeric_permutations() {
        let example = ">>> f([9, 3, 6, 4]) == [3, 6, 9, 4]";
        assert_eq!(
            comparisons(&ordered_example(example).unwrap(), false).as_deref(),
            Some("k(3)<=k(6)<k(9)<=k(4)")
        );
        assert_eq!(
            comparisons(&ordered_example(example).unwrap(), true).as_deref(),
            Some("k(3)>=k(6)>k(9)>=k(4)")
        );
        let hint =
            contract_hint("Stable descending sort. Example: [2, 3, -7] -> [-7, 2, 3] # unrelated")
                .unwrap();
        assert!(hint.contains("k(-7)>k(2)>=k(3)") && !hint.contains("unrelated"));
        for ambiguous in [
            "f([1,2,3]) == [1,2,4]",
            "f([1,1,2]) == [1,2,1]",
            "f([1,2,3]) == [1,2]",
            "f([1,2,3]) == [1,2,2]",
            "f([1,2,3], [3]) == [3,2,1]",
            "f(['x',2,3]) == [3,2,1]",
            "] [ -> []",
        ] {
            assert!(ordered_example(ambiguous).is_none());
        }
    }

    #[test]
    fn hints_address_the_stated_contract_without_repeating_file_instructions() {
        for sample in [
            "Sort events. Example: private data",
            "按日期排序，示例 private data",
        ] {
            let hint = contract_hint(sample).unwrap();
            assert!(hint.contains("ties") && !hint.contains("private data"));
        }
        assert!(contract_hint("return sorted(records)").is_none());
        assert!(contract_hint("def render(text: str): pass").is_none());
        assert!(contract_hint("def test(text: str) -> bool:")
            .unwrap()
            .contains("literal membership"));
    }
    #[test]
    fn strict_json_checks_nested_escaped_keys_without_echoing_data() {
        for ok in [
            r#"[{"k":true},{"k":[-1,0,1.25,"x",null]}]"#,
            r#"{"a":{"a":1}}"#,
        ] {
            assert!(json_problem(ok).is_none());
        }
        let bad = r#"[{"private":2,"priv\u0061te":3}]"#;
        let Some(Review::Discrepancy(note)) =
            check(&json!({"file_path":"output.JSON","after_content":bad}))
        else {
            panic!("missed duplicate")
        };
        assert!(note.contains("Duplicate") && !note.contains("private"));
        let bad = "{\n  \"private\": 1,}";
        let Some(Review::Discrepancy(note)) =
            check(&json!({"file_path":"data.json","after_content":bad}))
        else {
            panic!("missed syntax error")
        };
        assert!(note.contains("line 2") && !note.contains("private"));
        for ext in ["jsonl", "jsonc", "md"] {
            assert!(check(&json!({"file_path":format!("a.{ext}"),"after_content":bad})).is_none());
        }
        assert!(matches!(
            check(
                &json!({"file_path":"a.json","before_content":"// header\n{}","after_content":bad})
            ),
            Some(Review::Advisory(_))
        ));
        assert!(matches!(
            check(&json!({"file_path":"a.json","before_content":" \n","after_content":bad})),
            Some(Review::Discrepancy(_))
        ));
    }

    #[test]
    fn review_only_new_predicates_and_leave_extraction_and_anchored_patterns_alone() {
        for (path, change) in [
            ("lib.py", "    return bool(re.search(pattern, x))"),
            ("lib.py", "    return FMT.search(s) is not None"),
            ("lib.ts", "return /[A-Z]+/.test(code)"),
            ("lib.rs", "return re.is_match(s);"),
        ] {
            let after = format!("\n{change}");
            let mut receipt = json!({"file_path":path,"after_content":after});
            let Some(Review::Advisory(note)) = check(&receipt) else {
                panic!("expected a reminder")
            };
            assert!(note.contains("line 2") && note.contains("occurrences"));
            receipt["before_content"] = json!(format!("{change}\n"));
            assert!(check(&receipt).is_none());
        }
        for line in [
            "return re.fullmatch(p, s) is not None",
            "hit = re.search(pattern, text)",
            "return /^abc$/.test(text)",
            "# return regex.test()",
        ] {
            assert!(!partial_predicate(line));
        }
    }
}
