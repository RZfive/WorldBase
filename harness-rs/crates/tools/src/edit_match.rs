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

fn adapt_newlines(new: &str, content: &str) -> String {
    let eol = dominant_eol(content);
    let normalized = new.replace("\r\n", "\n").replace('\r', "\n");
    match eol {
        "\r\n" => normalized.replace('\n', "\r\n"),
        "\r" => normalized.replace('\n', "\r"),
        _ => normalized,
    }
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
        return Err(EditFailure::NotFound {
            hint: closest_hint(content, &normalized_old),
        });
    }
    let matches = normalized_content
        .text
        .match_indices(&normalized_old)
        .map(|(start, matched)| (start, start + matched.len()))
        .collect::<Vec<_>>();
    if matches.is_empty() {
        return Err(EditFailure::NotFound {
            hint: closest_hint(content, &normalized_old),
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

fn closest_hint(content: &str, normalized_old: &str) -> Option<String> {
    let target = normalized_old
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or(normalized_old)
        .trim();
    if target.is_empty() {
        return None;
    }
    let mut best: Option<(usize, usize, String)> = None;
    for (index, raw_line) in content.split('\n').enumerate() {
        let line = raw_line.trim_end_matches('\r');
        let normalized_line = normalize_text(line);
        let trimmed = normalized_line.trim();
        let score = if trimmed == target {
            target.chars().count() * 2 + 1
        } else {
            longest_common_substring_len(trimmed, target)
        };
        if score > 0 && best.as_ref().is_none_or(|(best_score, _, _)| score > *best_score) {
            let snippet = line.trim();
            let snippet = if snippet.chars().count() > 120 {
                format!("{}...", snippet.chars().take(120).collect::<String>())
            } else {
                snippet.to_string()
            };
            best = Some((score, index + 1, snippet));
        }
    }
    if let Some((_, line, snippet)) = best {
        return Some(format!("Closest match is near line {line}: {snippet:?}."));
    }
    if let Some(first) = content.lines().next().map(str::trim).filter(|line| !line.is_empty()) {
        let snippet = if first.chars().count() > 120 {
            format!("{}...", first.chars().take(120).collect::<String>())
        } else {
            first.to_string()
        };
        return Some(format!("Closest location is line 1: {snippet:?}."));
    }
    None
}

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

#[cfg(test)]
mod tests {
    use super::*;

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
