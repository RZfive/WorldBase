//! Keep text attached to its original Word or DrawingML run across multiple
//! disjoint edits. All offsets used to splice strings are UTF-8 boundaries.
use std::ops::Range;

const MAX_CELLS: usize = 1_048_576;
const MAX_SIDE: usize = 4096;

struct Edit {
    old: Range<usize>,
    new: Range<usize>,
}

fn common_bytes(a: impl Iterator<Item = char>, b: impl Iterator<Item = char>) -> usize {
    a.zip(b)
        .take_while(|(x, y)| x == y)
        .map(|(x, _)| x.len_utf8())
        .sum()
}

/// Find unchanged interior text with a bounded edit-distance alignment.
/// Substitutions cost less than deleting and reinserting a character. Keep
/// the two cost rows plus one byte of traceback per cell.
fn align(before: &str, after: &str, start: usize) -> Vec<Edit> {
    let single = || {
        vec![Edit {
            old: start..start + before.len(),
            new: start..start + after.len(),
        }]
    };
    if before.is_empty() || after.is_empty() || before.len().max(after.len()) > MAX_SIDE * 4 {
        return single();
    }
    let (n, m) = (before.chars().count(), after.chars().count());
    if n.max(m) > MAX_SIDE || n * m > MAX_CELLS {
        return single();
    }
    let a: Vec<_> = before.char_indices().collect();
    let b: Vec<_> = after.char_indices().collect();
    let mut prev: Vec<_> = (0..=m).collect();
    let mut next = vec![0; m + 1];
    let mut directions = vec![0_u8; n * m];
    const DIAGONAL: u8 = 0;
    const DELETE: u8 = 1;
    const INSERT: u8 = 2;
    for (i, &(_, old)) in a.iter().enumerate() {
        next[0] = i + 1;
        for (j, &(_, new)) in b.iter().enumerate() {
            let diagonal = prev[j] + usize::from(old != new);
            let delete = prev[j + 1] + 1;
            let insert = next[j] + 1;
            let best = diagonal.min(delete).min(insert);
            directions[i * m + j] = if best == diagonal {
                DIAGONAL
            } else if best == delete {
                DELETE
            } else {
                INSERT
            };
            next[j + 1] = best;
        }
        std::mem::swap(&mut prev, &mut next);
    }

    // Traverse backwards so later replacements can't shift earlier offsets.
    let (mut i, mut j) = (n, m);
    let mut end = (before.len(), after.len());
    let mut edits = Vec::new();
    while i > 0 && j > 0 {
        match directions[(i - 1) * m + j - 1] {
            DELETE => i -= 1,
            INSERT => j -= 1,
            _ => {
                i -= 1;
                j -= 1;
                let ((left, old), (right, new)) = (a[i], b[j]);
                if old != new {
                    continue;
                }
                let x = left + old.len_utf8();
                let y = right + new.len_utf8();
                if (x, y) != end {
                    edits.push(Edit {
                        old: start + x..start + end.0,
                        new: start + y..start + end.1,
                    });
                }
                end = (left, right);
            }
        }
    }
    if end != (0, 0) {
        edits.push(Edit {
            old: start..start + end.0,
            new: start..start + end.1,
        });
    }
    edits
}

fn owner(offsets: &[usize], at: usize) -> usize {
    let next = offsets.partition_point(|&pos| pos <= at);
    if next < offsets.len() {
        next - 1
    } else {
        offsets.windows(2).rposition(|s| s[0] != s[1]).unwrap_or(0)
    }
}

/// Word wraps the runs in a hyperlink. DrawingML puts the action in the
/// properties of each run. Both scans are in document order.
pub(super) fn linked_text(xml: &str, ns: &str, spans: &[(usize, usize)]) -> Vec<bool> {
    use crate::parse::scan_ooxml_elements;
    let mut linked = vec![false; spans.len()];
    if !xml.contains(if ns == "w" {
        "<w:hyperlink"
    } else {
        "<a:hlink"
    }) {
        return linked;
    }
    let containers = if ns == "w" {
        scan_ooxml_elements(xml, "<w:hyperlink", "</w:hyperlink>")
    } else {
        scan_ooxml_elements(xml, "<a:r", "</a:r>")
    };
    let mut i = 0;
    for (start, end) in containers {
        if ns == "a" {
            let run = &xml[start..end];
            if !run.contains("<a:hlinkClick") && !run.contains("<a:hlinkMouseOver") {
                continue;
            }
        }
        while i < spans.len() && spans[i].0 < end {
            linked[i] = spans[i].0 >= start && spans[i].1 <= end;
            i += 1;
        }
    }
    linked
}

pub(super) fn revised(
    before: &str,
    after: &str,
    offsets: &[usize],
    linked: &[bool],
    scope: Range<usize>,
) -> Vec<String> {
    let mut runs: Vec<_> = offsets
        .windows(2)
        .map(|r| before[r[0]..r[1]].to_owned())
        .collect();
    // Restrict alignment and insertion ownership to the requested source
    // range. Equal text just outside it may have different styling or links.
    let source = &before[scope.clone()];
    let prefix = common_bytes(source.chars(), after.chars());
    let suffix = common_bytes(
        source[prefix..].chars().rev(),
        after[prefix..].chars().rev(),
    );
    let old = prefix..source.len() - suffix;
    let new = prefix..after.len() - suffix;
    // A changed range can cover just one link even though the actual
    // changes are insertions immediately before *and* after its label.
    let head = owner(offsets, scope.start + prefix);
    let edits =
        if !linked[head] && head == owner(offsets, (scope.start + old.end).saturating_sub(1)) {
            vec![Edit { old, new }]
        } else {
            align(&source[old], &after[new], prefix)
        };
    let first_run = owner(offsets, scope.start);
    let last_run = owner(offsets, scope.end.saturating_sub(1));
    for mut edit in edits {
        edit.old.start += scope.start;
        edit.old.end += scope.start;
        let replacement = &after[edit.new];
        let mut first = owner(offsets, edit.old.start);
        if edit.old.is_empty() && edit.old.start > 0 && offsets[first] == edit.old.start {
            // At a link boundary keep inserted text outside the clickable
            // label. Otherwise extend a word or number into the left run
            // when the right run starts with a separator.
            let previous = owner(offsets, edit.old.start - 1);
            let left = before[..edit.old.start].chars().next_back();
            let right = before[edit.old.start..].chars().next();
            if linked[first] != linked[previous] {
                if linked[first] {
                    first = previous;
                }
            } else if left.is_some_and(char::is_alphanumeric)
                && replacement
                    .chars()
                    .next()
                    .is_some_and(char::is_alphanumeric)
                && !right.is_some_and(char::is_alphanumeric)
            {
                first = previous;
            }
        }
        let last = if edit.old.is_empty() {
            first = first.clamp(first_run, last_run);
            first
        } else {
            owner(offsets, edit.old.end - 1)
        };
        for index in first..=last {
            let start = edit.old.start.max(offsets[index]) - offsets[index];
            let end = edit.old.end.min(offsets[index + 1]) - offsets[index];
            runs[index].replace_range(start..end, if index == first { replacement } else { "" });
        }
    }
    runs
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{replace_docx_paragraph_text, replace_pptx_paragraph_text};

    fn apply(parts: &[&str], target: &str, links: &[bool]) -> Vec<String> {
        let mut offsets = vec![0];
        let mut before = String::new();
        for part in parts {
            before.push_str(part);
            offsets.push(before.len());
        }
        revised(&before, target, &offsets, links, 0..before.len())
    }

    #[test]
    fn word_link_with_multiple_runs_and_escaped_text_is_untouched() {
        let link = r#"<w:hyperlink r:id="r24"><w:r><w:t>X &#x26; </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Y</w:t></w:r></w:hyperlink>"#;
        let p = format!("<w:p><w:r><w:t>Q1 </w:t></w:r>{link}<w:r><w:t> 2024</w:t></w:r></w:p>");
        let actual = replace_docx_paragraph_text(&p, "Q2 X & Y 2025");
        assert_eq!(
            actual,
            p.replace("<w:t>Q1 ", r#"<w:t xml:space="preserve">Q2 "#)
                .replace("<w:t> 2024", r#"<w:t xml:space="preserve"> 2025"#)
        );
    }

    #[test]
    fn outside_insertions_stay_out_of_drawing_links_but_labels_can_be_edited() {
        for property in ["hlinkClick", "hlinkMouseOver"] {
            let link = format!(
                r#"<a:r><a:rPr b="1"><a:{property} r:id="r2"/></a:rPr><a:t>明细</a:t></a:r>"#
            );
            let p = format!("<a:p><a:r><a:t>请</a:t></a:r><a:r><a:t/></a:r>{link}<a:r><a:t>。</a:t></a:r></a:p>");
            let actual = replace_pptx_paragraph_text(&p, "请查看明细表。");
            assert!(actual.contains(&link), "{actual}");
            assert_eq!(crate::parse::paragraph_text(&actual, "a"), "请查看明细表。");
            let relabeled = replace_pptx_paragraph_text(&p, "请详情。");
            assert_eq!(
                relabeled,
                p.replace("<a:t>明细", r#"<a:t xml:space="preserve">详情"#)
            );
        }
    }

    #[test]
    fn adjacent_separators_keep_their_runs() {
        assert_eq!(
            apply(
                &["9", " ", "箱", "，", "3", " kg"],
                "90 箱，37 kg",
                &[false; 6]
            ),
            ["90", " ", "箱", "，", "37", " kg"]
        );
        assert_eq!(
            apply(&["", "", "a", "", " + ", "b", ""], "x + y", &[false; 7]),
            ["", "", "x", "", " + ", "y", ""]
        );
        assert_eq!(apply(&["", "", ""], "新", &[false; 3]), ["新", "", ""]);
    }

    #[test]
    fn capped_alignment_keeps_all_requested_text() {
        for (n, m) in [
            (MAX_SIDE + 1, 3),
            (3, MAX_SIDE + 1),
            (1025, 1024),
            (17000, 17000),
        ] {
            let left = "中".repeat(n);
            let right = "🙂".repeat(m);
            let edits = align(&left, &right, 0);
            assert_eq!(edits.len(), 1);
            assert_eq!(edits[0].old, 0..left.len());
            assert_eq!(edits[0].new, 0..right.len());
            let target = format!("x{right}y");
            assert_eq!(
                apply(&["x", &left, "old", "y"], &target, &[false; 4]).concat(),
                target
            );
        }
    }

    #[test]
    fn long_unchanged_edges_do_not_consume_the_alignment_budget() {
        let edge = "边缘".repeat(8000);
        assert_eq!(
            apply(
                &[&edge, "3", " & ", "5", &edge],
                &format!("{edge}8 & 1{edge}"),
                &[false; 5]
            ),
            [edge.as_str(), "8", " & ", "1", edge.as_str()]
        );
    }

    #[test]
    fn fragment_does_not_drift_into_identical_neighboring_styles_or_links() {
        let p = r#"<w:p><w:r><w:t>AB</w:t></w:r><w:hyperlink r:id="r1"><w:r><w:t>A</w:t></w:r></w:hyperlink></w:p>"#;
        let edit = |literal: &str, value: &str| {
            crate::ops::replace_paragraph_text(
                p,
                value,
                "w",
                crate::ops::TextTarget::Fragment(literal),
            )
        };
        let removed = edit("AB", "").unwrap();
        assert_eq!(
            removed,
            p.replace("<w:t>AB", r#"<w:t xml:space="preserve">"#)
        );
        let extended = edit("BA", "BA12").unwrap();
        assert_eq!(
            extended,
            p.replace("<w:t>A<", r#"<w:t xml:space="preserve">A12<"#)
        );
        for needle in ["", " ", "a", "A", "BAA"] {
            assert!(edit(needle, "x").is_err(), "{needle}");
        }
    }

    #[test]
    fn fragment_requires_a_unique_literal_even_when_matches_overlap() {
        let p = "<a:p><a:r><a:t>甲甲甲A </a:t></a:r><a:br/><a:r><a:t>B &amp; C</a:t></a:r></a:p>";
        let edit = |needle: &str| {
            crate::ops::replace_paragraph_text(
                p,
                "改好🙂",
                "a",
                crate::ops::TextTarget::Fragment(needle),
            )
        };
        assert!(edit("甲甲").is_err());
        assert!(edit("A B").is_err());
        let revised = edit("A \nB &").unwrap();
        assert_eq!(
            crate::parse::paragraph_text(&revised, "a"),
            "甲甲甲改好🙂 C"
        );
    }

    #[test]
    fn localized_edits_preserve_the_full_surrounding_unicode_text() {
        let parts = ["A", "中🙂", "e\u{301}", "", " ", "\t", "👨‍👩‍👦", "XYZ"];
        let offsets = std::iter::once(0)
            .chain(parts.iter().scan(0, |end, p| {
                *end += p.len();
                Some(*end)
            }))
            .collect::<Vec<_>>();
        let original = parts.concat();
        let boundaries = original
            .char_indices()
            .map(|(i, _)| i)
            .chain([original.len()])
            .collect::<Vec<_>>();
        for (i, &start) in boundaries.iter().enumerate() {
            for &end in &boundaries[i + 1..] {
                for replacement in ["", "中🙂", "e", "AB", " \tA", "XYZZZ", "👨‍👩‍👦"]
                {
                    let changed = revised(
                        &original,
                        replacement,
                        &offsets,
                        &[false, true, true, false, true, false, true, false],
                        start..end,
                    );
                    let mut expected = original.clone();
                    expected.replace_range(start..end, replacement);
                    assert_eq!(changed.concat(), expected);
                    for (run, edge) in offsets.windows(2).enumerate() {
                        if edge[1] <= start || edge[0] >= end {
                            assert_eq!(changed[run], parts[run]);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn varied_utf8_runs_reassemble_exactly() {
        let parts = [
            "",
            "a",
            "&",
            "界",
            "0",
            "🙂",
            "q\u{301}",
            "🧑‍🔧",
            " ",
            "a0",
            "11",
        ];
        let mut seed = 7u32;
        let mut index = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as usize % parts.len()
        };
        for _ in 0..5000 {
            let original = (0..=index()).map(|_| parts[index()]).collect::<Vec<_>>();
            let target = (0..index()).map(|_| parts[index()]).collect::<String>();
            let links = (0..original.len()).map(|_| index() < 4).collect::<Vec<_>>();
            let result = apply(&original, &target, &links);
            assert_eq!(result.len(), original.len());
            assert_eq!(result.concat(), target, "{original:?} {links:?}");
        }
    }
}
