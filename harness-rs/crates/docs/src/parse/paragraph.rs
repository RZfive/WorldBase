//! Editable inline text. A tab stop is formatting, while a run-level tab
//! is a visible character. Page breaks do not count as soft line breaks.
use super::{extract_xml_attribute, scan_ooxml_elements};

pub(crate) fn spans(xml: &str, ns: &str) -> Vec<(usize, usize)> {
    let mut spans = scan_ooxml_elements(xml, &format!("<{ns}:t"), &format!("</{ns}:t>"));
    if ns == "a" && xml.contains("<a:br") {
        spans.extend(scan_ooxml_elements(xml, "<a:br", "</a:br>"));
    } else if ns == "w" && ["<w:tab", "<w:br", "<w:cr"].iter().any(|s| xml.contains(s)) {
        let runs = scan_ooxml_elements(xml, "<w:r", "</w:r>");
        for tag in ["tab", "br", "cr"] {
            let mut i = 0;
            let controls = scan_ooxml_elements(xml, &format!("<w:{tag}"), &format!("</w:{tag}>"));
            for (start, end) in controls {
                while i < runs.len() && runs[i].1 <= start {
                    i += 1;
                }
                if i == runs.len() || runs[i].0 > start || end > runs[i].1 {
                    continue;
                }
                if tag == "br"
                    && extract_xml_attribute(&xml[start..end], &["w:type", "type"])
                        .is_some_and(|t| t != "textWrapping")
                {
                    continue;
                }
                spans.push((start, end));
            }
        }
    }
    if !spans.windows(2).all(|w| w[0].1 <= w[1].0) {
        // Malformed nested text must never create overlapping splice ranges.
        spans.sort_unstable();
        let mut until = 0;
        spans.retain(|&(start, end)| {
            if start < until {
                return false;
            }
            until = end;
            true
        });
    }
    spans
}

pub(crate) fn separator(element: &str) -> Option<char> {
    if element.starts_with("<w:tab") {
        Some('\t')
    } else if element.starts_with("<w:br")
        || element.starts_with("<w:cr")
        || element.starts_with("<a:br")
    {
        Some('\n')
    } else {
        None
    }
}

/// A real template can legitimately contain masters and layouts only.
/// A corrupt manifest or dangling slide reference is still an error.
pub(super) fn empty_presentation(presentation: &str, relationships: &str) -> bool {
    const PPT: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
    const RELS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
    let (Ok(doc), Ok(rels)) = (
        roxmltree::Document::parse(presentation),
        roxmltree::Document::parse(relationships),
    ) else {
        return false;
    };
    doc.root_element().has_tag_name((PPT, "presentation"))
        && doc
            .root_element()
            .children()
            .any(|n| n.has_tag_name((PPT, "notesSz")))
        && !doc.descendants().any(|n| n.has_tag_name("sldId"))
        && rels.root_element().has_tag_name((RELS, "Relationships"))
        && !rels
            .root_element()
            .children()
            .any(|n| n.attribute("Type").is_some_and(|v| v.ends_with("/slide")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguish_empty_templates_from_incomplete_presentations() {
        let template = r#"<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:notesSz cx="42" cy="61"/></p:presentation>"#;
        let relationships = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>"#;
        assert!(empty_presentation(template, relationships));
        assert!(!empty_presentation(template, ""));
        assert!(!empty_presentation("<presentation/>", relationships));
        let linked = template.replace(
            "<p:notesSz",
            "<p:sldIdLst><p:sldId/></p:sldIdLst><p:notesSz",
        );
        assert!(!empty_presentation(&linked, relationships));
        let unresolved = relationships.replace(
            "</Relationships>",
            r#"<Relationship Id="r1" Type="urn:ooxml/slide"/></Relationships>"#,
        );
        assert!(!empty_presentation(template, &unresolved));
    }
}
