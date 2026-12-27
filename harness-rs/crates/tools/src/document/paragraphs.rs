//! Read a long Word or PowerPoint document in source order. Explicit page
//! reads inspect the current file without registering more document copies.
use super::{fits, LIMIT};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

// Leave room for identifiers, the cursor, bounded query and guidance. Count
// encoded characters, not input bytes, in the same units as the agent.
const BODY: usize = LIMIT - 3_500;

#[derive(Default)]
struct Page {
    query: Option<String>,
    version: Option<String>,
    slide: usize,
    paragraph: usize,
    offset: usize,
}

fn number(input: &Value, field: &str, default: usize) -> Result<usize> {
    let Some(value) = input.get(field) else {
        return Ok(default);
    };
    value
        .as_u64()
        .and_then(|n| n.try_into().ok())
        .with_context(|| format!("{field} must be a non-negative integer."))
}

impl Page {
    fn request(input: &Value, slides: bool) -> Result<Self> {
        ensure!(
            slides || input.get("slide_start").is_none(),
            "slide_start requires a .pptx file."
        );
        let query = if let Some(value) = input.get("find_text") {
            let s = value.as_str().context("find_text must be a string.")?;
            ensure!(
                !s.trim().is_empty() && s.chars().count() <= 256,
                "find_text needs 1–256 characters of text."
            );
            Some(s.to_owned())
        } else {
            None
        };
        let version = if let Some(v) = input.get("paragraph_version") {
            let digest = v.as_str().unwrap_or_default();
            ensure!(
                input.get("paragraph_start").is_some()
                    && digest.len() == 64
                    && digest.bytes().all(|b| b.is_ascii_hexdigit()),
                "Use paragraph_version and paragraph_start exactly as supplied in next."
            );
            Some(digest.to_ascii_lowercase())
        } else {
            None
        };
        let page = Page {
            query,
            version,
            slide: number(input, "slide_start", 1)?,
            paragraph: number(input, "paragraph_start", 0)?,
            offset: number(input, "char_start", 0)?,
        };
        ensure!(page.slide > 0, "slide_start is one-based.");
        ensure!(
            page.offset == 0 || input.get("paragraph_start").is_some(),
            "char_start needs the source paragraph_start."
        );
        Ok(page)
    }
}

pub(super) fn selection(path: &Path, input: &Value) -> Result<Option<Value>> {
    if ![
        "slide_start",
        "paragraph_start",
        "char_start",
        "find_text",
        "paragraph_version",
    ]
    .iter()
    .any(|s| input.get(*s).is_some())
    {
        return Ok(None);
    }
    ensure!(
        ![
            "sheet",
            "sheet_start",
            "range",
            "include_layout",
            "workbook_version",
            "cell_start"
        ]
        .iter()
        .any(|s| input.get(*s).is_some()),
        "Use paragraph and spreadsheet options separately."
    );
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    ensure!(
        matches!(ext.as_str(), "docx" | "doc" | "pptx" | "ppt"),
        "Paragraph options require a .docx or .pptx file."
    );
    let options = Page::request(input, matches!(ext.as_str(), "pptx" | "ppt"))?;
    let parsed = worldbase_docs::parse_file(path)?;
    render(&parsed, options).map(Some)
}

pub(super) fn first(parsed: &Value) -> Result<Value> {
    render(
        parsed,
        Page {
            slide: 1,
            ..Page::default()
        },
    )
}

fn cursor(slide: usize, index: usize, offset: usize, is_deck: bool, query: Option<&str>) -> Value {
    let mut next = json!({"paragraph_start":index});
    if is_deck {
        next["slide_start"] = json!(slide);
    }
    if offset > 0 {
        next["char_start"] = json!(offset);
    }
    if let Some(q) = query {
        next["find_text"] = json!(q);
    }
    next
}

fn escaped_len(c: char) -> usize {
    match c {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{08}' | '\u{0c}' => 2,
        '\0'..='\u{1f}' => 6,
        _ => 1,
    }
}

/// Use the structured paragraph view rather than ZIP timestamps or an
/// artifact ID. A continuation may be served by another CLI invocation.
fn paragraph_version(parsed: &Value) -> Result<String> {
    let mut hash = Sha256::new();
    serde_json::to_writer(
        &mut hash,
        &(
            "paragraphs-v1",
            &parsed["kind"],
            &parsed["slides"],
            &parsed["imageCount"],
        ),
    )?;
    if parsed["kind"] == "pptx" {
        for item in parsed["items"].as_array().context("Missing slide list.")? {
            serde_json::to_writer(&mut hash, &(&item["number"], &item["paragraphItems"]))?;
        }
    } else {
        serde_json::to_writer(
            &mut hash,
            &(&parsed["paragraphs"], &parsed["paragraphMetadata"]),
        )?;
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn render(parsed: &Value, options: Page) -> Result<Value> {
    if let Some(expected) = &options.version {
        ensure!(
            expected == &paragraph_version(parsed)?,
            "Document paragraphs changed during pagination. Discard earlier pages and restart doc_parse with the same path and find_text if applicable. Omit all continuation fields."
        );
    }
    let is_deck = parsed["kind"] == "pptx";
    let mut result = json!({
        "kind":parsed["kind"], "view":"paragraphs", "imageCount":parsed["imageCount"],
        "hint":"Use doc_parse with the same path and all next fields to continue. Search with find_text. For doc_draft use paragraphIndex and slide when present. Use docx_replace_fragment or pptx_replace_fragment with a unique exact expectBefore and the replacement in afterText for local changes. Read the whole paragraph before replacing it.",
    });
    if is_deck {
        let n = number(parsed, "slides", 0)?;
        ensure!(
            options.slide <= n.max(1),
            "slide_start exceeds the slide count."
        );
        result["slides"] = json!(n);
    }
    for field in ["artifact_id", "artifactId"] {
        if let Some(value) = parsed.get(field) {
            result[field] = value.clone();
        }
    }
    let mut items = Vec::new();
    let mut remaining = BODY;
    let mut next = Value::Null;
    let mut count = 0;
    let mut matches = 0;
    let lower = options.query.as_ref().map(|q| q.to_ascii_lowercase());
    let mut append =
        |slide: usize, index: usize, value: &Value, metadata: Option<&Value>| -> Result<()> {
            let text = value.as_str().context("Missing Office paragraph text.")?;
            count += 1;
            let hit = if let Some(needle) = &lower {
                let folded = text.to_ascii_lowercase();
                let Some(at) = folded.find(needle) else {
                    return Ok(());
                };
                // ASCII folding preserves byte offsets. Expose the original
                // spelling even when the match is beyond the first chunk.
                Some((
                    at,
                    &text[at..at + needle.len()],
                    folded.rfind(needle) == Some(at),
                ))
            } else {
                None
            };
            matches += 1;
            if !next.is_null() || (slide, index) < (options.slide, options.paragraph) {
                return Ok(());
            }
            let offset = if items.is_empty() { options.offset } else { 0 };
            if offset > 0 {
                ensure!(
                    (slide, index) == (options.slide, options.paragraph),
                    "char_start does not identify a matching paragraph."
                );
            }
            let start = if offset == 0 {
                0
            } else {
                text.char_indices()
                    .nth(offset)
                    .context("char_start exceeds paragraph length.")?
                    .0
            };
            let mut item = json!({"paragraphIndex":index,"text":""});
            if is_deck {
                item["slide"] = json!(slide);
            }
            if let Some(m) = metadata {
                if let Some(style) = m["paragraphStyle"].as_str().filter(|s| !s.is_empty()) {
                    if style.chars().count() <= 256 {
                        item["paragraphStyle"] = json!(style);
                    } else {
                        item["styleOmitted"] = json!(true);
                    }
                }
                if m["type"] != "paragraph" {
                    item["type"] = m["type"].clone();
                    item["level"] = m["level"].clone();
                }
            }
            if let Some((at, literal, unique)) = hit {
                item["matchChar"] = json!(text[..at].chars().count());
                item["matchText"] = json!(literal);
                item["uniqueMatch"] = json!(unique);
            }
            let overhead = item.to_string().chars().count() + 1;
            let mut cost = overhead;
            let mut end = text.len();
            let mut chars = offset;
            for (i, c) in text[start..].char_indices() {
                cost += escaped_len(c);
                if cost > remaining {
                    if !items.is_empty() {
                        // Prefer whole paragraphs over a small tail fragment.
                        next = cursor(slide, index, 0, is_deck, options.query.as_deref());
                        return Ok(());
                    }
                    end = start + i;
                    next = cursor(slide, index, chars, is_deck, options.query.as_deref());
                    break;
                }
                chars += 1;
            }
            if start > 0 || end < text.len() {
                item["partial"] = json!(true);
                item["charStart"] = json!(offset);
                item["charEnd"] = json!(chars);
                item["totalChars"] = json!(text.chars().count());
            }
            item["text"] = json!(&text[start..end]);
            remaining = remaining.saturating_sub(cost);
            items.push(item);
            Ok(())
        };
    if is_deck {
        for page in parsed["items"].as_array().context("Missing slide list.")? {
            let slide = number(page, "number", 0)?;
            for p in page["paragraphItems"]
                .as_array()
                .context("Missing slide text.")?
            {
                let index = number(p, "paragraphIndex", 0)?;
                append(slide, index, &p["text"], None)?;
            }
        }
    } else {
        let paragraphs = parsed["paragraphs"]
            .as_array()
            .context("Missing paragraph list.")?;
        let metadata = parsed["paragraphMetadata"]
            .as_array()
            .context("Missing Word metadata.")?;
        ensure!(
            paragraphs.len() == metadata.len(),
            "Incomplete paragraph metadata."
        );
        for (p, m) in paragraphs.iter().zip(metadata) {
            let index = number(m, "docxParagraphIndex", 0)?;
            append(1, index, p, Some(m))?;
        }
    }
    ensure!(
        options.offset == 0 || !items.is_empty(),
        "char_start needs an existing matching paragraph."
    );
    result["paragraphCount"] = json!(count);
    result["matchedParagraphs"] = json!(matches);
    result["paragraphItems"] = Value::Array(items);
    result["complete"] = json!(next.is_null());
    if !next.is_null() {
        let version = match options.version {
            Some(value) => value,
            None => paragraph_version(parsed)?,
        };
        next["paragraph_version"] = json!(version);
    }
    result["next"] = next;
    ensure!(
        fits(&result),
        "Office paragraph response exceeds the inline limit."
    );
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &[String]) -> Value {
        let meta: Vec<_> = text
            .iter()
            .enumerate()
            .map(|(i, _)| {
                json!({
                    "docxParagraphIndex":2*i+1,"type":"paragraph"
                })
            })
            .collect();
        json!({"kind":"docx","paragraphs":text,"paragraphMetadata":meta,
        "imageCount":2,"artifact_id":"doc_1","artifactId":"doc_1"})
    }

    #[test]
    fn long_query_crosses_utf8_and_escaped_json_boundaries_without_gaps() {
        let value = format!(
            "{}Find Me {}",
            "🙂\n\"中文\\\t\r".repeat(6000),
            "x".repeat(35000)
        );
        let doc = word(&["no".into(), value.clone(), "fIND ME later".into()]);
        let mut input = json!({"find_text":"FiNd Me"});
        let mut out = String::new();
        let mut calls = 0;
        let mut other = 0;
        loop {
            let page = render(&doc, Page::request(&input, false).unwrap()).unwrap();
            calls += 1;
            assert!(calls <= 8 && fits(&page));
            assert_eq!(page["paragraphCount"], 3);
            assert_eq!(page["matchedParagraphs"], 2);
            for item in page["paragraphItems"].as_array().unwrap() {
                if item["paragraphIndex"] == 3 {
                    assert_eq!(item["partial"], true);
                    assert_eq!(item["matchChar"], 48000);
                    assert_eq!(item["charStart"], out.chars().count());
                    out.push_str(item["text"].as_str().unwrap());
                    assert_eq!(item["charEnd"], out.chars().count());
                    assert_eq!(item["totalChars"], value.chars().count());
                } else {
                    assert_eq!(item["paragraphIndex"], 5);
                    assert_eq!(item["text"], "fIND ME later");
                    other += 1;
                }
            }
            if page["complete"] == true {
                assert!(page["next"].is_null());
                break;
            }
            input = page["next"].clone();
            assert_eq!(input["find_text"], "FiNd Me");
        }
        assert_eq!(out, value);
        assert_eq!(other, 1);
        assert!(calls >= 3);
    }

    #[test]
    fn slide_cursor_uses_real_source_indices_and_only_skips_starting_slide_prefix() {
        let pages = json!({"kind":"pptx","slides":4,"items":[
        {"number":1,"paragraphItems":[{"paragraphIndex":9,"text":"ignored"}]},
        {"number":2,"paragraphItems":[{"paragraphIndex":1,"text":"earlier"},{"paragraphIndex":4,"text":"中".repeat(22000)}]},
        {"number":3,"paragraphItems":[]},
        {"number":4,"paragraphItems":[{"paragraphIndex":0,"text":"x".repeat(8400)}]}]});
        let opts = Page::request(&json!({"slide_start":2,"paragraph_start":3}), true).unwrap();
        let one = render(&pages, opts).unwrap();
        assert_eq!(one["paragraphItems"].as_array().unwrap().len(), 1);
        assert_eq!(one["paragraphItems"][0]["slide"], 2);
        assert_eq!(one["paragraphItems"][0]["paragraphIndex"], 4);
        assert_eq!(
            one["next"],
            json!({"slide_start":4,"paragraph_start":0,"paragraph_version":paragraph_version(&pages).unwrap()})
        );
        let two = render(&pages, Page::request(&one["next"], true).unwrap()).unwrap();
        assert_eq!(two["complete"], true);
        assert_eq!(two["paragraphItems"][0]["slide"], 4);
        assert_eq!(
            two["paragraphItems"][0]["text"].as_str().unwrap().len(),
            8400
        );
    }

    #[test]
    fn rejects_stale_text_even_outside_the_query_and_before_using_a_character_offset() {
        let mut doc = word(&["prior".into(), "α".repeat(61_000), "other".into()]);
        let first = render(
            &doc,
            Page::request(&json!({"find_text":"α"}), false).unwrap(),
        )
        .unwrap();
        let next = &first["next"];
        assert!(next["char_start"].as_u64().unwrap() > 0);
        assert_eq!(next["paragraph_version"].as_str().unwrap().len(), 64);
        let read = |doc: &Value| render(doc, Page::request(next, false).unwrap());
        doc["artifact_id"] = json!("unrelated-copy");
        assert_eq!(
            read(&doc).unwrap()["next"]["paragraph_version"],
            next["paragraph_version"]
        );
        // Even text outside the current result would invalidate an old page.
        doc["paragraphs"][2] = json!("after");
        assert!(read(&doc)
            .unwrap_err()
            .to_string()
            .contains("restart doc_parse"));
        doc["paragraphs"][2] = json!("other");
        doc["paragraphMetadata"][0]["docxParagraphIndex"] = json!(0);
        assert!(read(&doc).is_err());
        doc["paragraphMetadata"][0]["docxParagraphIndex"] = json!(1);
        doc["paragraphs"][1] = json!("α");
        assert!(read(&doc)
            .unwrap_err()
            .to_string()
            .contains("restart doc_parse"));
        let fresh = render(
            &doc,
            Page::request(&json!({"find_text":"α"}), false).unwrap(),
        )
        .unwrap();
        assert_eq!(fresh["paragraphItems"][0]["text"], "α");
    }

    #[test]
    fn wrong_or_incomplete_continuation_parameters_fail_instead_of_importing() {
        for input in [
            json!({"paragraph_version":"0".repeat(64)}),
            json!({"paragraph_start":2,"paragraph_version":null}),
            json!({"paragraph_start":2,"paragraph_version":"0".repeat(63)}),
            json!({"paragraph_start":2,"paragraph_version":"x".repeat(64)}),
        ] {
            assert!(selection(Path::new("missing.docx"), &input)
                .unwrap_err()
                .to_string()
                .contains("paragraph_version"));
        }
        let doc = word(&["updated".into()]);
        let old = json!({"paragraph_start":1});
        assert_eq!(
            render(&doc, Page::request(&old, false).unwrap()).unwrap()["paragraphItems"][0]["text"],
            "updated"
        );
    }

    #[test]
    fn detects_slide_reordering_and_text_change_but_ignores_unrelated_archive_metadata() {
        let mut deck = json!({"kind":"pptx","slides":3,"items":[
            {"number":1,"paragraphItems":[{"paragraphIndex":0,"text":"a".repeat(20_000)}]},
            {"number":2,"paragraphItems":[{"paragraphIndex":1,"text":"b".repeat(20_000)}]},
            {"number":3,"paragraphItems":[{"paragraphIndex":2,"text":"last"}]}
        ]});
        let page = first(&deck).unwrap();
        let next = &page["next"];
        let read = |deck: &Value| render(deck, Page::request(next, true).unwrap());
        deck["archiveUpdated"] = json!(true);
        assert!(read(&deck).is_ok());
        deck["items"][2]["paragraphItems"][0]["text"] = json!("edit");
        assert!(read(&deck).is_err());
        deck["items"][2]["paragraphItems"][0]["text"] = json!("last");
        deck["items"].as_array_mut().unwrap().swap(0, 1);
        assert!(read(&deck).is_err());
    }

    #[test]
    fn many_short_paragraphs_keep_source_styles_and_artifact_references() {
        let mut doc = word(&vec!["a".into(); 1300]);
        doc["paragraphMetadata"][0]["type"] = json!("heading");
        doc["paragraphMetadata"][0]["level"] = json!(2);
        doc["paragraphMetadata"][0]["paragraphStyle"] = json!("Title");
        doc["paragraphMetadata"][1]["paragraphStyle"] = json!("x".repeat(30000));
        let page = first(&doc).unwrap();
        assert!(fits(&page));
        assert_eq!(page["artifact_id"], "doc_1");
        assert_eq!(page["artifactId"], "doc_1");
        assert_eq!(page["imageCount"], 2);
        assert_eq!(page["paragraphItems"][0]["paragraphStyle"], "Title");
        assert_eq!(page["paragraphItems"][0]["level"], 2);
        assert_eq!(page["paragraphItems"][1]["styleOmitted"], true);
        let n = page["paragraphItems"].as_array().unwrap().len();
        assert_eq!(page["next"]["paragraph_start"], 2 * n + 1);
        assert_eq!(page["complete"], false);
    }

    #[test]
    fn validate_options_before_opening_a_document() {
        let source = Path::new("not-read.docx");
        for args in [
            json!({"slide_start":1}),
            json!({"find_text":"   "}),
            json!({"find_text":false}),
            json!({"find_text":"y".repeat(257)}),
            json!({"paragraph_start":-1}),
            json!({"paragraph_start":"1"}),
            json!({"char_start":2}),
            json!({"paragraph_start":0,"sheet":"X"}),
            json!({"paragraph_start":0,"include_layout":false}),
        ] {
            let message = selection(source, &args).unwrap_err().to_string();
            assert!(!message.contains("open docx"), "{message}");
        }
        assert!(selection(Path::new("book.xlsx"), &json!({"find_text":"X"})).is_err());
        assert!(Page::request(&json!({"slide_start":0}), true).is_err());
        let doc = word(&["abc".into()]);
        for (i, ch) in [(0, 1), (1, 3), (3, 1)] {
            let opts = Page::request(&json!({"paragraph_start":i,"char_start":ch}), false).unwrap();
            assert!(render(&doc, opts).is_err());
        }
    }

    #[test]
    fn literal_search_does_not_pull_in_other_paragraphs_or_regex_matches() {
        let doc = word(&["a.b".into(), "axb".into(), "合同".into(), "第二期".into()]);
        for query in ["A.B", "合同第二期", "a.*", "任意"] {
            let opts = Page::request(&json!({"find_text":query}), false).unwrap();
            let result = render(&doc, opts).unwrap();
            assert_eq!(result["complete"], true);
            assert_eq!(result["matchedParagraphs"], usize::from(query == "A.B"));
            assert_eq!(
                result["paragraphItems"].as_array().unwrap().len(),
                usize::from(query == "A.B")
            );
        }
    }
}
