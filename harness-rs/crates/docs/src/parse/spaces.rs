//! Preserve plain, whitespace-only inline strings. With no xml:space marker
//! the normal reader can turn " " into "". That distinction matters for
//! exact keys, blanks and LEN. Only consult the original XML on an ambiguous
//! empty result, once per sheet. Leave rich text and formula caches alone.
use super::worksheet_xml::{with_sheet, PART_BYTES};
use crate::ops::cell_position;
use anyhow::{ensure, Context, Result};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use serde_json::Value;
use std::cell::OnceCell;
use std::collections::BTreeMap;
use std::io::BufRead;
use std::path::Path;

type Position = (u32, u32);
type Spaces = BTreeMap<Position, String>;
const TOTAL_BYTES: usize = 2 * 1024 * 1024;
const MAX_ENTRIES: usize = 65_536;
const MAX_STRING: usize = 32_767;

pub(super) struct InlineSpaces<'a> {
    path: &'a Path,
    name: &'a str,
    values: OnceCell<Spaces>,
}
impl<'a> InlineSpaces<'a> {
    pub(super) fn new(path: &'a Path, name: &'a str) -> Self {
        Self {
            path,
            name,
            values: OnceCell::new(),
        }
    }
    pub(super) fn restore(&self, pos: Position, value: Value, formula: bool) -> Value {
        if formula || value.as_str() != Some("") {
            return value;
        }
        let evidence = self.values.get_or_init(|| {
            with_sheet(self.path, self.name, |reader| scan(reader)).unwrap_or_default()
        });
        match evidence.get(&pos) {
            Some(s) => Value::String(s.clone()),
            None => value,
        }
    }
}

// A valid address is required. Never infer one from the row or the part name.
fn inline(cell: &BytesStart<'_>) -> Option<Position> {
    if cell.try_get_attribute("t").ok()??.value.as_ref() != "inlineStr" {
        return None;
    }
    let attr = cell.try_get_attribute("r").ok()??;
    let address = attr.value.as_ref();
    let (r, c) = cell_position(address).ok()?;
    Some((r - 1, c - 1))
}

fn whitespace(text: &str) -> bool {
    text.bytes()
        .all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
}

fn scan(input: impl BufRead) -> Result<Spaces> {
    let mut xml = Reader::from_reader(input);
    xml.config_mut().expand_empty_elements = true;
    let mut buf = vec![];
    // Accept only worksheet/sheetData/row/c/is/t. A rich-text run, a
    // phonetic annotation, a second text node or an embedded formula makes
    // the original string ambiguous, so keep the normal reader's result.
    const TAGS: [&str; 6] = ["worksheet", "sheetData", "row", "c", "is", "t"];
    let mut depth = 0usize;
    let mut matched = 0usize;
    let mut active = None;
    let mut seen = false;
    let mut text = String::new();
    let mut found = BTreeMap::new();
    let mut bytes = 0;
    loop {
        match xml.read_event_into(&mut buf)? {
            Event::Start(tag) => {
                ensure!(depth < 128, "worksheet nesting too deep");
                if matched == depth && TAGS.get(depth) == Some(&tag.local_name().as_ref()) {
                    matched += 1;
                    if matched == 4 {
                        active = inline(&tag);
                        seen = false;
                        text.clear();
                    } else if matched == 6 {
                        if seen {
                            active = None;
                        }
                        seen = true;
                    }
                } else if active.is_some() {
                    active = None;
                }
                depth += 1;
            }
            Event::End(_) => {
                if depth == 4 && matched == 4 {
                    if let Some(pos) = active.take().filter(|_| seen && !text.is_empty()) {
                        bytes += text.len();
                        ensure!(
                            bytes <= TOTAL_BYTES && found.len() < MAX_ENTRIES,
                            "too many whitespace cells"
                        );
                        ensure!(
                            found.insert(pos, std::mem::take(&mut text)).is_none(),
                            "duplicate inline text"
                        );
                    }
                }
                depth = depth.checked_sub(1).context("unbalanced sheet")?;
                matched = matched.min(depth);
            }
            Event::Text(t) if active.is_some() && matched == 6 => {
                let part = t.xml10_content();
                if text.len() + part.len() <= MAX_STRING && whitespace(&part) {
                    text.push_str(&part);
                } else {
                    active = None;
                }
            }
            Event::GeneralRef(r) if active.is_some() && matched == 6 => {
                if let Some(c @ (' ' | '\t' | '\n' | '\r')) =
                    r.resolve_char_ref()?.filter(|_| text.len() < MAX_STRING)
                {
                    text.push(c);
                } else {
                    active = None;
                }
            }
            Event::CData(_) if active.is_some() => active = None,
            Event::DocType(_) => anyhow::bail!("unexpected document type"),
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    ensure!(
        depth == 0 && xml.buffer_position() <= PART_BYTES,
        "truncated worksheet"
    );
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::{write_xlsx, Sheet};
    use crate::parse::{worksheet::read_range, xlsx};
    use serde_json::json;
    use std::fs::File;
    use std::io::{Read, Write};
    use zip::ZipArchive;
    use zip::{write::SimpleFileOptions, ZipWriter};

    #[test]
    fn only_explicit_plain_whitespace_text_is_an_alternative_to_an_empty_value() -> Result<()> {
        let xml = r#"<x:worksheet xmlns:x="urn:test">
          <x:sheetData><x:row r="3">
          <x:c r="A3" t="inlineStr"><x:is><x:t>&#9; &#x20;&#13;&#10;</x:t></x:is></x:c>
          <x:c r="B3" t="inlineStr"><x:is><x:t>word </x:t></x:is></x:c>
          <x:c r="C3" t="inlineStr"><x:is><x:t/></x:is></x:c>
          <x:c r="D3" t="inlineStr"><x:is><x:r><x:t>  </x:t></x:r></x:is></x:c>
          <x:c r="E3" t="inlineStr"><x:is><x:t> </x:t><x:t> </x:t></x:is></x:c>
          <x:c r="F3" t="inlineStr"><x:f>1</x:f><x:is><x:t> </x:t></x:is></x:c>
          <x:c r="G3" t="str"><x:v> </x:v></x:c>
          <x:c r="J3" t="inlineStr"><x:is><x:t> &amp; </x:t></x:is></x:c>
          <x:c t="inlineStr"><x:is><x:t> </x:t></x:is></x:c>
          <x:c r="Z3" t="inlineStr"><x:is><x:t>   </x:t></x:is></x:c>
          </x:row></x:sheetData>
          <x:ext><x:row><x:c r="X3" t="inlineStr"><x:is><x:t> </x:t></x:is></x:c></x:row></x:ext>
        </x:worksheet>"#;
        assert_eq!(
            scan(xml.as_bytes())?,
            BTreeMap::from([((2, 0), "\t  \r\n".into()), ((2, 25), "   ".into())])
        );
        let long = xml.replace("   </x:t>", " ".repeat(MAX_STRING + 1).as_str());
        assert!(scan(long.as_bytes()).is_err());
        let long = xml.replace(
            "   </x:t>",
            &format!("{}{}", " ".repeat(MAX_STRING + 1), "</x:t>"),
        );
        assert_eq!(scan(long.as_bytes())?.len(), 1);
        assert!(scan(b"<!DOCTYPE x><worksheet/>".as_slice()).is_err());
        Ok(())
    }

    #[test]
    fn actual_values_and_formula_caches_do_not_trigger_or_use_a_supplemental_read() {
        let spaces = InlineSpaces::new(Path::new("missing.xlsx"), "A");
        for (value, formula) in [
            (json!(null), false),
            (json!(false), false),
            (json!(0), false),
            (json!("key"), false),
            (json!(""), true),
            (json!("  "), false),
        ] {
            assert_eq!(spaces.restore((0, 0), value.clone(), formula), value);
        }
        assert!(spaces.values.get().is_none());
        assert_eq!(spaces.restore((0, 0), json!(""), false), json!(""));
        assert!(spaces.values.get().is_some());
    }

    #[test]
    fn the_same_literal_spaces_survive_whole_and_selected_reads_without_rewriting_the_zip(
    ) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let original = dir.path().join("base.xlsx");
        let path = dir.path().join("check.xlsx");
        write_xlsx(
            &original,
            &[
                Sheet {
                    name: "Other".into(),
                    rows: vec![vec!["ok".into()]],
                },
                Sheet {
                    name: "Part & 表".into(),
                    rows: vec![],
                },
            ],
        )?;
        let mut input = ZipArchive::new(File::open(original)?)?;
        let mut output = ZipWriter::new(File::create(&path)?);
        for i in 0..input.len() {
            let mut entry = input.by_index(i)?;
            let name = entry.name().replace("sheet2.xml", "sheet91.xml");
            let mut data = String::new();
            entry.read_to_string(&mut data)?;
            if name == "xl/worksheets/sheet91.xml" {
                data=r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="5">
                <c r="B5" t="inlineStr"><is><t>    </t></is></c>
                <c r="C5" t="str"><f>IF(1,"","n")</f><v></v></c>
                <c r="E5" t="inlineStr"><is><t> &#9;&#10;</t></is></c>
                <c r="F5" t="inlineStr"><is><t xml:space="preserve"> tag </t></is></c>
                </row></sheetData></worksheet>"#.to_owned();
            } else {
                data = data.replace("sheet2.xml", "sheet91.xml");
            }
            output.start_file(name, SimpleFileOptions::default())?;
            output.write_all(data.as_bytes())?;
        }
        output.finish()?;
        let before = std::fs::read(&path)?;
        let full = xlsx(&path)?;
        let range = read_range(&path, "Part & 表", "B5:F5")?;
        let expected = json!([["    ", "", null, " \t\n", " tag "]]);
        assert_eq!(full["sheets"][0]["rows"], json!([["ok"]]));
        assert_eq!(full["sheets"][1]["rows"], expected);
        assert_eq!(range["sheets"][0]["rows"], expected);
        assert_eq!(
            range["sheets"][0]["formulas"],
            json!({"C5":"IF(1,\"\",\"n\")"})
        );
        assert_eq!(std::fs::read(path)?, before);
        Ok(())
    }
}
