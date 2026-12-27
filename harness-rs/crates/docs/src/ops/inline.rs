//! Serialize edited inline text without putting control nodes in a text tag.
use crate::{
    edit::xml_escape,
    parse::{paragraph::separator, scan_ooxml_elements},
};

pub(super) fn normalize_breaks(text: &str) -> std::borrow::Cow<'_, str> {
    if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n").into()
    } else {
        text.into()
    }
}

pub(super) fn word(text: &str, old: &str) -> String {
    let mut result = String::new();
    let mut available = separator(old);
    let mut start = 0;
    for (end, ch) in text.match_indices(['\n', '\t']) {
        if start != end {
            result.push_str(&word_text(&text[start..end]));
        }
        if ch.chars().next() == available {
            result.push_str(old);
            available = None;
        } else {
            result.push_str(if ch == "\n" { "<w:br/>" } else { "<w:tab/>" });
        }
        start = end + 1;
    }
    if start < text.len() || (text.is_empty() && available.is_none()) {
        result.push_str(&word_text(&text[start..]));
    }
    result
}

fn word_text(text: &str) -> String {
    format!(r#"<w:t xml:space="preserve">{}</w:t>"#, xml_escape(text))
}

fn slide_text(text: &str) -> String {
    format!(r#"<a:t xml:space="preserve">{}</a:t>"#, xml_escape(text))
}

/// Outside a run, a break and text runs are siblings. Preserve the original
/// break (including its attributes and properties) if it is still present.
pub(super) fn slide_runs(text: &str, old: &str) -> String {
    let mut result = String::new();
    for (i, part) in text.split('\n').enumerate() {
        if i != 0 {
            result.push_str(if i == 1 && !old.is_empty() {
                old
            } else {
                "<a:br/>"
            });
        }
        if !part.is_empty() || (text.is_empty() && old.is_empty()) {
            result.push_str("<a:r>");
            result.push_str(&slide_text(part));
            result.push_str("</a:r>");
        }
    }
    result
}

/// Splitting an existing run requires copying its properties to the second
/// run. Do not synthesize a run closing tag inside a field.
pub(super) fn slide_in_run(text: &str, xml: &str, runs: &[(usize, usize)], at: usize) -> String {
    if !text.contains('\n') {
        return slide_text(text);
    }
    let i = runs.partition_point(|&(_, end)| end <= at);
    let Some(&(start, _)) = runs.get(i).filter(|&&(start, _)| start < at) else {
        return slide_text(text);
    };
    let prefix = &xml[start..at];
    let properties = scan_ooxml_elements(prefix, "<a:rPr", "</a:rPr>")
        .first()
        .map_or("", |&(s, e)| &prefix[s..e]);
    let mut result = String::new();
    for (i, line) in text.split('\n').enumerate() {
        if i != 0 {
            result.push_str("</a:r><a:br/><a:r>");
            result.push_str(properties);
        }
        result.push_str(&slide_text(line));
    }
    result
}

#[cfg(test)]
mod tests {
    use crate::ops::{replace_docx_paragraph_text as word, replace_pptx_paragraph_text as slide};
    use crate::parse::paragraph_text;

    fn valid(xml: &str) {
        let wrapped = format!(r#"<test xmlns:a="urn:drawing" xmlns:w="urn:word">{xml}</test>"#);
        roxmltree::Document::parse(&wrapped).unwrap();
    }

    #[test]
    fn only_inline_controls_contribute_visible_office_text() {
        let p = r#"<w:p><w:pPr><w:tabs><w:tab w:pos="11"/></w:tabs></w:pPr>
        <w:r><w:t>部门</w:t><w:tab/><w:tab></w:tab><w:t>甲</w:t><w:br w:type="page"/>
        <w:br w:type="column"/><w:br w:clear="all"/><w:t>乙</w:t><w:cr/><w:t>丙</w:t>
        <!-- <w:tab/> --><w:br w:type="textWrapping"/></w:r></w:p>"#;
        assert_eq!(paragraph_text(p, "w"), "部门\t\t甲\n乙\n丙\n");
        assert_eq!(word(p, "部门\t\t甲\n乙\n丙\n"), p);
        let next = word(p, "部门\t\t丁\n戊\n己\n");
        valid(&next);
        assert_eq!(paragraph_text(&next, "w"), "部门\t\t丁\n戊\n己\n");
        for tag in [
            r#"<w:tab w:pos="11"/>"#,
            r#"<w:br w:type="column"/>"#,
            r#"<w:br w:clear="all"/>"#,
            "<w:cr/>",
        ] {
            assert!(next.contains(tag));
        }
    }

    #[test]
    fn word_replaces_controls_as_run_children_including_empty_paragraphs() {
        for p in [
            "<w:p/>",
            "<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t></w:r></w:p>",
        ] {
            let next = word(p, "\tA&B\r\n好\rC\t");
            valid(&next);
            assert_eq!(paragraph_text(&next, "w"), "\tA&B\n好\nC\t");
            assert_eq!(next.matches("<w:tab/>").count(), 2);
            assert_eq!(next.matches("<w:br/>").count(), 2);
            assert!(!next.contains(['\n', '\t', '\r']));
            let flat = word(&next, "A&B好C");
            valid(&flat);
            assert_eq!(paragraph_text(&flat, "w"), "A&B好C");
            assert!(!flat.contains("<w:tab") && !flat.contains("<w:br"));
        }
    }

    #[test]
    fn inserted_word_paragraph_encodes_soft_breaks_and_tabs() {
        let p = crate::ops::docx_paragraph_xml(
            "题目\t名称\r\n第一节",
            crate::ops::ParagraphStyle::Bold,
        );
        valid(&p);
        assert_eq!(paragraph_text(&p, "w"), "题目\t名称\n第一节");
        assert!(p.contains("<w:b/>") && p.contains("<w:tab/>") && p.contains("<w:br/>"));
    }

    #[test]
    fn slide_soft_break_has_siblings_and_retains_its_own_properties() {
        let br = r#"<a:br><a:rPr sz="2300"/></a:br>"#;
        let p = format!("<a:p><a:r><a:t>A</a:t></a:r>{br}<a:r><a:t>B</a:t></a:r></a:p>");
        let next = slide(&p, "C\nD");
        valid(&next);
        assert!(next.contains(br));
        assert_eq!(paragraph_text(&next, "a"), "C\nD");
        let single = slide(&next, "CD");
        assert!(!single.contains("<a:br"));
        assert_eq!(paragraph_text(&single, "a"), "CD");
        valid(&single);
    }

    #[test]
    fn new_slide_lines_copy_run_properties_without_touching_the_field_wrapper() {
        let p = r#"<a:p><a:r><a:rPr b="1"/><a:t>AB</a:t></a:r><a:fld id="s"><a:t>1</a:t></a:fld><a:endParaRPr/></a:p>"#;
        let next = slide(p, "A\n<\nB1");
        valid(&next);
        assert_eq!(paragraph_text(&next, "a"), "A\n<\nB1");
        assert_eq!(next.matches(r#"<a:rPr b="1"/>"#).count(), 3);
        assert_eq!(next.matches("</a:r><a:br/><a:r>").count(), 2);
        assert!(next.ends_with(r#"<a:fld id="s"><a:t>1</a:t></a:fld><a:endParaRPr/></a:p>"#));
        let fresh = slide("<a:p><a:endParaRPr/></a:p>", "\nX\n\nY\n");
        valid(&fresh);
        assert_eq!(fresh.matches("<a:br/>").count(), 4);
        assert_eq!(paragraph_text(&fresh, "a"), "\nX\n\nY\n");
    }

    #[test]
    fn varied_edits_round_trip_in_both_office_namespaces() {
        let mut seed = 93281u32;
        let mut pick = |n| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as usize % n
        };
        let values = [
            "", "b", "🙂", "份", "&", "<", " ", "\t", "\n", "\n\n", "好\t",
        ];
        let mut doc = "<w:p/>".to_owned();
        let mut ppt = "<a:p/>".to_owned();
        for _ in 0..320 {
            let target = (0..pick(11))
                .map(|_| values[pick(values.len())])
                .collect::<String>();
            doc = word(&doc, &target);
            ppt = slide(&ppt, &target);
            valid(&doc);
            valid(&ppt);
            assert_eq!(paragraph_text(&doc, "w"), target);
            assert_eq!(paragraph_text(&ppt, "a"), target);
        }
    }
}
