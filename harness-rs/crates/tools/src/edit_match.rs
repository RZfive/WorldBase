//! Exact-first text replacement with an OpenCode-style normalized fallback.
//!
//! The fallback canonicalizes smart typography and NBSP, normalizes CRLF/CR
//! to LF for matching, trims trailing spaces/tabs per line, and maps every
//! normalized byte back to the original file so untouched bytes (including the
//! file's original line endings) are preserved.

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum EditFailure {
    NotFound { hint: Option<String> },
    NotUnique { occurrences: usize },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EditOutcome {
    pub(crate) updated: String,
    pub(crate) replacements: usize,
}

struct NormalizedContent {
    text: String,
    starts: Vec<usize>,
    ends: Vec<usize>,
}

fn canonical_char(character: char) -> char {
    match character {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' | '\u{2032}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' | '\u{2033}' => '"',
        '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}'
        | '\u{2212}' | '\u{2E3A}' | '\u{2E3B}' => '-',
        '\u{00A0}' | '\u{2007}' | '\u{202F}' => ' ',
        _ => character,
    }
}

fn normalize_content(content: &str) -> NormalizedContent {
    let mut text = String::new();
    let mut starts = Vec::new();
    let mut ends = Vec::new();
    let mut offset = 0usize;
    for part in content.split_inclusive('\n') {
        let has_newline = part.ends_with('\n');
        let body_with_cr = if has_newline {
            &part[..part.len() - 1]
        } else {
            part
        };
        let body = if has_newline && body_with_cr.ends_with('\r') {
            &body_with_cr[..body_with_cr.len() - 1]
        } else {
            body_with_cr
        };
        let mut canonical = Vec::new();
        for (index, character) in body.char_indices() {
            canonical.push((canonical_char(character), offset + index, character.len_utf8()));
        }
        let mut end = canonical.len();
        while end > 0 && matches!(canonical[end - 1].0, ' ' | '\t') {
            end -= 1;
        }
        for &(character, start, length) in &canonical[..end] {
            let mut buffer = [0u8; 4];
            let encoded = character.encode_utf8(&mut buffer);
            for _ in 0..encoded.len() {
                starts.push(start);
                ends.push(start + length);
            }
            text.push(character);
        }
        if has_newline {
            let newline_start = offset + body.len();
            let newline_end = offset + part.len();
            starts.push(newline_start);
            ends.push(newline_end);
            text.push('\n');
        }
        offset += part.len();
    }
    NormalizedContent {
        text,
        starts,
        ends,
    }
}

fn normalize_text(text: &str) -> String {
    normalize_content(text).text
}

fn dominant_eol(content: &str) -> &'static str {
    if content.contains("\r\n") {
        "\r\n"
    } else if content.contains('\r') && !content.contains('\n') {
        "\r"
    } else {
        "\n"
    }
}

pub(crate) fn adapt_newlines(new: &str, content: &str) -> String {
    let eol = dominant_eol(content);
    let normalized = new.replace("\r\n", "\n").replace('\r', "\n");
    match eol {
        "\r\n" => normalized.replace('\n', "\r\n"),
        "\r" => normalized.replace('\n', "\r"),
        _ => normalized,
    }
}

/// Error-only guidance. Coordinates are 1-based and must be rechecked by
/// the caller. Never use them to redirect a write on stale input.
pub(crate) fn line_hint(positions: impl Iterator<Item = usize>) -> String {
    const LIMIT: usize = 12;
    let mut rows = Vec::new();
    for row in positions {
        if rows.last() == Some(&row) {
            continue;
        }
        if rows.len() == LIMIT {
            rows.sort_unstable();
            return format!(" Exact match lines: {rows:?} (more omitted).");
        }
        rows.push(row);
    }
    if rows.is_empty() {
        String::new()
    } else {
        rows.sort_unstable();
        format!(" Exact match lines: {rows:?}.")
    }
}

/// Use the same non-overlapping exact occurrences as apply_edit. Normalized
/// matches are intentionally not described as exact. Count each byte of the
/// intervening text at most once, including newlines inside earlier matches.
pub(crate) fn duplicate_hint(content: &str, old: &str) -> String {
    if old.trim().is_empty() {
        return String::new();
    }
    let mut from = 0;
    let mut line = 1;
    line_hint(content.match_indices(old).map(|(at, _)| {
        line += content.as_bytes()[from..at]
            .iter()
            .filter(|&&b| b == b'\n')
            .count();
        from = at;
        line
    }))
}

pub(crate) fn apply_edit(
    content: &str,
    old: &str,
    new: &str,
    replace_all: bool,
) -> std::result::Result<EditOutcome, EditFailure> {
    let exact_occurrences = content.matches(old).count();
    if exact_occurrences > 0 {
        if !replace_all && exact_occurrences > 1 {
            return Err(EditFailure::NotUnique {
                occurrences: exact_occurrences,
            });
        }
        let replacement = adapt_newlines(new, content);
        let updated = if replace_all {
            content.replace(old, &replacement)
        } else {
            let index = content.find(old).expect("occurrence already checked");
            format!(
                "{}{}{}",
                &content[..index],
                replacement,
                &content[index + old.len()..]
            )
        };
        return Ok(EditOutcome {
            updated,
            replacements: if replace_all {
                exact_occurrences
            } else {
                1
            },
        });
    }

    let normalized_content = normalize_content(content);
    let normalized_old = normalize_text(old);
    if normalized_old.is_empty() {
        return Err(EditFailure::NotFound { hint: None });
    }
    let matches = normalized_content
        .text
        .match_indices(&normalized_old)
        .map(|(start, matched)| (start, start + matched.len()))
        .collect::<Vec<_>>();
    if matches.is_empty() {
        return Err(EditFailure::NotFound {
            hint: closest_hint(content, &normalized_content.text, &normalized_old),
        });
    }
    if !replace_all && matches.len() > 1 {
        return Err(EditFailure::NotUnique {
            occurrences: matches.len(),
        });
    }
    let ranges = matches
        .iter()
        .map(|&(start, end)| {
            let original_start = normalized_content
                .starts
                .get(start)
                .copied()
                .unwrap_or(content.len());
            let mut original_end = if end > start {
                normalized_content
                    .ends
                    .get(end - 1)
                    .copied()
                    .unwrap_or(content.len())
            } else {
                original_start
            };
            let ends_at_line_boundary = normalized_content
                .text
                .as_bytes()
                .get(end)
                .map_or(true, |byte| *byte == b'\n');
            if ends_at_line_boundary {
                while content
                    .as_bytes()
                    .get(original_end)
                    .is_some_and(|byte| *byte == b' ' || *byte == b'\t')
                {
                    original_end += 1;
                }
            }
            (original_start, original_end)
        })
        .collect::<Vec<_>>();
    let replacement = adapt_newlines(new, content);
    let mut updated = content.to_string();
    for (start, end) in ranges.iter().rev() {
        if *start <= *end && *end <= updated.len() {
            updated.replace_range(*start..*end, &replacement);
        }
    }
    Ok(EditOutcome {
        updated,
        replacements: matches.len(),
    })
}

fn closest_hint(content: &str, normalized: &str, normalized_old: &str) -> Option<String> {
    let target = normalized_old
        .lines()
        .find(|line| !line.trim().is_empty())?
        .trim();
    // Normalization never changes the number of newlines. Reuse the text
    // built by apply_edit. Only the selected snippet needs the original bytes.
    let indexed = normalized.split('\n').map(str::trim);
    let best = indexed.clone().position(|line| line == target).or_else(|| {
        let index = Substrings::new(target);
        let mut selected = None;
        let mut score = 0;
        for (i, line) in indexed.enumerate() {
            // The score counts chars; byte length is a safe upper bound.
            if line.len() <= score {
                continue;
            }
            let candidate = index.longest(line);
            if candidate > score {
                score = candidate;
                selected = Some(i);
            }
        }
        selected
    });
    let snippet = |line: &str| {
        let mut chars = line.trim().chars();
        let mut s = chars.by_ref().take(120).collect::<String>();
        if chars.next().is_some() {
            s.push_str("...");
        }
        s
    };
    if let Some(index) = best {
        let text = snippet(content.split('\n').nth(index)?);
        return Some(format!(
            "Closest match is near line {}: {text:?}.",
            index + 1
        ));
    }
    let first = content.lines().next()?.trim();
    (!first.is_empty()).then(|| format!("Closest location is line 1: {:?}.", snippet(first)))
}

// Suffix automaton for the first nonblank query line. Built only on a miss.
// Scan all source lines without a query-sized DP pass for every source char.
// Scores are Unicode scalar counts. This index has no say in what is written.
#[derive(Clone, Default)]
struct State {
    longest: usize,
    suffix: Option<usize>,
    edges: std::collections::BTreeMap<char, usize>,
}

struct Substrings(Vec<State>);

impl Substrings {
    fn new(text: &str) -> Self {
        let mut states = vec![State::default()];
        let mut last = 0;
        for ch in text.chars() {
            let current = states.len();
            states.push(State {
                longest: states[last].longest + 1,
                suffix: Some(0),
                ..State::default()
            });
            let mut parent = Some(last);
            while let Some(p) = parent {
                if let Some(&q) = states[p].edges.get(&ch) {
                    let length = states[p].longest + 1;
                    if states[q].longest == length {
                        states[current].suffix = Some(q);
                    } else {
                        // Split a state shared by the new shorter suffix and
                        // an existing longer one. Both retain its continuations.
                        let clone = states.len();
                        states.push(State {
                            longest: length,
                            ..states[q].clone()
                        });
                        states[q].suffix = Some(clone);
                        states[current].suffix = Some(clone);
                        while let Some(i) = parent {
                            if states[i].edges.get(&ch) != Some(&q) {
                                break;
                            }
                            states[i].edges.insert(ch, clone);
                            parent = states[i].suffix;
                        }
                    }
                    break;
                }
                states[p].edges.insert(ch, current);
                parent = states[p].suffix;
            }
            last = current;
        }
        Self(states)
    }

    fn longest(&self, line: &str) -> usize {
        let (mut at, mut length, mut best) = (0, 0, 0);
        for ch in line.chars() {
            loop {
                if let Some(&next) = self.0[at].edges.get(&ch) {
                    at = next;
                    length += 1;
                    best = best.max(length);
                    break;
                }
                let Some(parent) = self.0[at].suffix else {
                    length = 0;
                    break;
                };
                at = parent;
                length = self.0[at].longest;
            }
        }
        best
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substring_index_agrees_with_the_character_dp_reference() {
        fn longest_common_substring_len(left: &str, right: &str) -> usize {
            let left = left.chars().collect::<Vec<_>>();
            let right = right.chars().collect::<Vec<_>>();
            let mut previous = vec![0usize; right.len() + 1];
            let mut best = 0usize;
            for left_char in left {
                let mut current = vec![0usize; right.len() + 1];
                for (index, right_char) in right.iter().enumerate() {
                    if left_char == *right_char {
                        current[index + 1] = previous[index] + 1;
                        best = best.max(current[index + 1]);
                    }
                }
                previous = current;
            }
            best
        }

        let mut words = vec![String::new()];
        for _ in 0..4 {
            let earlier = std::mem::take(&mut words);
            words.push(String::new());
            for s in earlier {
                for ch in ['a', 'é', '🌗'] {
                    words.push(format!("{s}{ch}"));
                }
            }
        }
        words.extend(
            [
                "mississippi",
                "abcbcababcb",
                "aaaaaaab",
                "aaéaaa🌗",
                "e\u{301}b",
            ]
            .map(String::from),
        );
        for target in &words {
            let index = Substrings::new(target);
            for line in &words {
                assert_eq!(
                    index.longest(line),
                    longest_common_substring_len(line, target),
                    "target={target:?}, line={line:?}"
                );
            }
        }
    }

    #[test]
    fn closest_hints_keep_first_ties_and_original_unicode_without_changing_match_policy() {
        let miss = |text, old| {
            let EditFailure::NotFound { hint } = apply_edit(text, old, "!", false).unwrap_err()
            else {
                panic!("expected no match");
            };
            hint
        };
        assert_eq!(
            miss("A 東京🌘\r\nB 東京🌘\r\nC", "東京🌗"),
            Some("Closest match is near line 1: \"A 東京🌘\".".to_owned())
        );
        assert_eq!(
            miss(
                "Re-run\r\n   “run”\u{a0}again \t\r\n    “run” again",
                "\n\"run\" again\nmissing"
            ),
            Some(format!(
                "Closest match is near line 2: {:?}.",
                "“run”\u{a0}again"
            ))
        );
        assert_eq!(
            miss("bar", "xy"),
            Some("Closest location is line 1: \"bar\".".to_owned())
        );
        assert_eq!(miss("\nbar", "xy"), None);
        assert_eq!(miss("\nbar", "   "), None);
        let long = "🌘".repeat(121);
        assert_eq!(
            miss(&long, "🌘!"),
            Some(format!(
                "Closest match is near line 1: \"{}...\".",
                "🌘".repeat(120)
            ))
        );
    }

    #[test]
    fn duplicate_hints_only_show_distinct_exact_start_rows() {
        let source = "\u{feff}αα\r\n标题\r\nα\r\n标题\r\nα";
        assert_eq!(
            duplicate_hint(source, "α"),
            " Exact match lines: [1, 3, 5]."
        );
        assert_eq!(
            duplicate_hint(source, "α\r\n标题"),
            " Exact match lines: [1, 3]."
        );
        assert!(duplicate_hint(source, "α\n标题").is_empty());
        assert!(duplicate_hint("“quoted” and “quoted”", "\"quoted\"").is_empty());
        assert!(duplicate_hint(source, "\r\n").is_empty());
        assert!(duplicate_hint(source, "").is_empty());
        assert_eq!(
            duplicate_hint(&"x x\n".repeat(30), "x"),
            " Exact match lines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] (more omitted)."
        );
        assert!(!duplicate_hint(&"x x\n".repeat(12), "x").contains("omitted"));
    }

    #[test]
    fn exact_match_takes_priority_over_normalization() {
        let content = "alpha beta alpha";
        let outcome = apply_edit(content, "alpha", "x", false).unwrap_err();
        assert_eq!(outcome, EditFailure::NotUnique { occurrences: 2 });
        let outcome = apply_edit(content, "alpha", "x", true).unwrap();
        assert_eq!(outcome.updated, "x beta x");
        assert_eq!(outcome.replacements, 2);
    }

    #[test]
    fn smart_quotes_dashes_and_nbsp_match_their_ascii_forms() {
        let content = "say \u{201C}hello\u{201D} \u{2014} done\u{00A0}now";
        let outcome = apply_edit(content, "say \"hello\" - done now", "replaced", false).unwrap();
        assert_eq!(outcome.updated, "replaced");
        assert_eq!(outcome.replacements, 1);
    }

    #[test]
    fn trailing_whitespace_is_trimmed_per_line_without_touching_other_lines() {
        let content = "first line   \nsecond line\t\nthird line\n";
        let outcome = apply_edit(
            content,
            "first line\nsecond line",
            "one\ntwo",
            false,
        )
        .unwrap();
        assert_eq!(outcome.updated, "one\ntwo\nthird line\n");
    }

    #[test]
    fn crlf_and_lf_are_preserved_when_replacing() {
        let crlf = "one\r\ntwo\r\nthree\r\n";
        let outcome = apply_edit(crlf, "one\ntwo", "uno\ndos", false).unwrap();
        assert_eq!(outcome.updated, "uno\r\ndos\r\nthree\r\n");

        let lf = "one\ntwo\nthree\n";
        let outcome = apply_edit(lf, "one\r\ntwo", "uno\ndos", false).unwrap();
        assert_eq!(outcome.updated, "uno\ndos\nthree\n");
    }

    #[test]
    fn normalized_matches_keep_uniqueness_and_replace_all_semantics() {
        let content = "say \u{201C}hi\u{201D}   \nand \u{201C}hi\u{201D}\n";
        let error = apply_edit(content, "\"hi\"", "bye", false).unwrap_err();
        assert_eq!(error, EditFailure::NotUnique { occurrences: 2 });
        let outcome = apply_edit(content, "\"hi\"", "bye", true).unwrap();
        assert_eq!(outcome.updated, "say bye\nand bye\n");
        assert_eq!(outcome.replacements, 2);
    }

    #[test]
    fn not_found_reports_the_closest_line() {
        let content = "alpha\nfn main() {\n    println!(\"hi\");\n}\n";
        let error = apply_edit(content, "fn mian()", "fn main()", false).unwrap_err();
        match error {
            EditFailure::NotFound { hint } => {
                let hint = hint.expect("expected closest hint");
                assert!(hint.contains("line 2"), "{hint}");
                assert!(hint.contains("fn main()"), "{hint}");
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
