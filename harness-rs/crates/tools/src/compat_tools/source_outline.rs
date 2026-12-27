//! Source locations for unbounded previews and exact declaration reads.
//! The index and the returned lines always use the same bounded snapshot.
pub(super) mod qualified;
pub(super) mod scoped;
use serde_json::{json, Value};
use std::path::Path;
use worldbase_coding::smart_editor::{parse_file, LanguageId, ParsedFile, SymbolEntry, SymbolKind};

const MAX_SOURCE: u64 = worldbase_search::MAX_SOURCE_SNAPSHOT_BYTES as u64;
const MAX_RANGES: usize = 48;
const MAX_CHARS: usize = 1_800;

pub(super) fn capture(input: &Value, path: &Path, size: u64) -> Option<Vec<u8>> {
    // Explicit line requests, including an explicit first page, are scoped
    // to their requested lines. Even symbol names outside them are omitted.
    if !(4096..=MAX_SOURCE).contains(&size)
        || input.get("start_line").is_some()
        || input.get("max_lines").is_some()
        || input.get("symbol").is_some()
        || LanguageId::from_path(path).is_err()
    {
        return None;
    }
    Some(Vec::with_capacity(size as usize))
}

fn identifier(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 64
        && text
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '$'))
}

fn parse(path: &Path, bytes: &[u8]) -> Option<ParsedFile> {
    let source = std::str::from_utf8(bytes).ok()?;
    if bytes.len() as u64 > MAX_SOURCE || source.contains(['\0', '\u{fffd}']) {
        return None;
    }
    let file = parse_file(path, source).ok()?;
    indexable(&file).then_some(file)
}

fn indexable(file: &ParsedFile) -> bool {
    if file.has_syntax_errors() || file.tree.root_node().descendant_count() > 80_000 {
        return false;
    }
    // The shared symbol index recursively visits declarations. Skip
    // pathological nesting and avoid indexing generated deep expressions.
    let mut cursor = file.tree.walk();
    loop {
        if cursor.depth() > 48 {
            return false;
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return true;
            }
        }
    }
}

pub(super) fn index(path: &Path, bytes: &[u8]) -> Option<Vec<SymbolEntry>> {
    Some(parse(path, bytes)?.symbols())
}

pub(super) fn requested(input: &Value, path: &Path, size: u64) -> anyhow::Result<Option<String>> {
    let Some(raw) = input.get("symbol") else {
        return Ok(None);
    };
    anyhow::ensure!(
        input.get("start_line").is_none() && input.get("max_lines").is_none(),
        "Use symbol or a line range, not both."
    );
    let name = raw.as_str().unwrap_or_default();
    anyhow::ensure!(
        name.len() <= 256 && name.split('.').all(identifier),
        "Use an exact declaration name or qualified name such as Class.method."
    );
    anyhow::ensure!(
        size <= MAX_SOURCE && LanguageId::from_path(path).is_ok(),
        "Symbol reads require a supported source file up to 256 KiB. Use grep_workspace or numbered lines."
    );
    Ok(Some(name.to_owned()))
}

fn declaration(entry: &SymbolEntry) -> bool {
    matches!(
        entry.kind,
        SymbolKind::Type | SymbolKind::Interface | SymbolKind::Function | SymbolKind::Method
    ) && identifier(&entry.name)
        && entry.parent_path.iter().all(|p| identifier(p))
}

// Resolve against an immutable in-memory snapshot. Never pick the first
// overload or expand a miss to a whole-file read. Report only locations and
// unambiguous names, never partial code from a guessed target.
pub(super) fn locate(path: &Path, bytes: &[u8], name: &str) -> anyhow::Result<(u64, u64)> {
    let span = resolve(path, bytes, name)?;
    Ok((span.first, span.last))
}

struct Declaration {
    first: u64,
    last: u64,
    bytes: std::ops::Range<usize>,
}

fn resolve(path: &Path, bytes: &[u8], name: &str) -> anyhow::Result<Declaration> {
    let Some(file) = parse(path, bytes) else {
        anyhow::bail!("Cannot index this source. Use grep_workspace or numbered lines.")
    };
    let (parent, leaf) = name
        .rsplit_once('.')
        .map_or((None, name), |(p, n)| (Some(p), n));
    let mut found: Option<Declaration> = None;
    let symbols = file.symbols();
    for entry in &symbols {
        if entry.name != leaf
            || !declaration(entry)
            || parent.is_some_and(|value| {
                !entry
                    .parent_path
                    .iter()
                    .map(String::as_str)
                    .eq(value.split('.'))
            })
        {
            continue;
        }
        let mut range = entry.byte_range();
        let mut first = entry.line() as u64;
        let mut last = (entry.end_row + usize::from(entry.end_column > 0)) as u64;
        if let Some(node) = file
            .tree
            .root_node()
            .named_descendant_for_byte_range(entry.start_byte, entry.end_byte)
        {
            // Include decorators and export wrappers attached to this declaration.
            if let Some(wrapper) = node
                .parent()
                .filter(|node| matches!(node.kind(), "decorated_definition" | "export_statement"))
            {
                range = wrapper.byte_range();
                first = wrapper.start_position().row as u64 + 1;
                let end = wrapper.end_position();
                last = (end.row + usize::from(end.column > 0)) as u64;
            }
        }
        anyhow::ensure!(first <= last, "Invalid source range. Use numbered lines.");
        if let Some(Declaration { first: prior, .. }) = found {
            let choices = if parent.is_none() {
                qualified::choices(&symbols, leaf)
            } else {
                String::new()
            };
            anyhow::bail!("Multiple declarations match, including lines {prior} and {first}. Qualify the name or use numbered lines.{choices}")
        }
        found = Some(Declaration {
            first,
            last,
            bytes: range,
        });
    }
    found.ok_or_else(|| {
        anyhow::anyhow!("Declaration not found. Check the exact name with grep_workspace.")
    })
}

fn ranges(symbols: &[SymbolEntry], end: u64) -> Option<Value> {
    let mut available = vec![];
    for symbol in symbols {
        if !declaration(symbol) || symbol.parent_path.len() > 3 {
            continue;
        }
        let start = symbol.line();
        let last = symbol.end_row + usize::from(symbol.end_column > 0);
        if last as u64 <= end || last < start || last - start >= 2000 {
            continue;
        }
        let mut name = symbol.parent_path.clone();
        name.push(symbol.name.clone());
        let row = json!([name.join("."), start, last - start + 1]);
        let cost = row.to_string().chars().count() + 1;
        available.push((row, cost));
    }
    // A first-N list systematically hides declarations near the end.
    // Spread the bounded sample across the file in source order.
    let n = available.len();
    for take in (1..=n.min(MAX_RANGES)).rev() {
        let selected = (0..take).map(|i| &available[i * (n - 1) / (take - 1).max(1)]);
        if selected.clone().map(|(_, cost)| cost).sum::<usize>() <= MAX_CHARS {
            let rows = selected.map(|(row, _)| row).collect::<Vec<_>>();
            return Some(json!({
                "columns": ["symbol", "start_line", "max_lines"],
                "omitted_ranges": n - take,
                "ranges": rows
            }));
        }
    }
    None
}

pub(super) fn attach(page: &mut Value, symbols: &[SymbolEntry]) {
    let _ = fit(page, |end| ranges(symbols, end));
}

fn fit(page: &mut Value, hints_for: impl Fn(u64) -> Option<Value>) -> Option<()> {
    // If space is needed, move complete trailing rows to the next page,
    // then regenerate hints against the actual page boundary. At most
    // three passes, no partial mutation if a safe fit cannot be found.
    let mut used = page.to_string().chars().count() + 32;
    let mut text = page["content"].as_str()?;
    let original = text.len();
    let original_end = page["end_line"].as_u64()?;
    let mut end = original_end;
    for _ in 0..3 {
        let hints = hints_for(end)?;
        let limit = 30_000usize.checked_sub(hints.to_string().chars().count())?;
        if used <= limit {
            if end < original_end {
                page["content"] = Value::String(text.to_owned());
                page["end_line"] = json!(end);
                page["next_start_line"] = json!(end + 1);
            }
            page["later_definitions"] = hints;
            return Some(());
        }
        while used > limit {
            let (head, row) = text.rsplit_once('\n')?;
            if head.is_empty() || original - head.len() > 6_000 {
                return None;
            }
            used = used.checked_sub(serde_json::to_string(row).ok()?.chars().count())?;
            end = end.checked_sub(1)?;
            text = head;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn later(path: &Path, bytes: &[u8], end: u64) -> Option<Value> {
        ranges(&index(path, bytes)?, end)
    }

    #[test]
    fn locator_resolves_qualified_declarations_and_rejects_duplicates() {
        for (path, text, name, first, last) in [
            (
                "item.py",
                "# intro\n@memo\ndef entry():\n    return 5\n",
                "entry",
                2,
                4,
            ),
            (
                "item.py",
                "class Task:\n    def 执行(self): return 3\n",
                "Task.执行",
                2,
                2,
            ),
            (
                "item.js",
                "export default function entry() {\n  return 3\n}\n",
                "entry",
                1,
                3,
            ),
            (
                "item.ts",
                "export class Shelf {\n    cost(x: number) {return x}\n}\n",
                "Shelf.cost",
                2,
                2,
            ),
            (
                "item.tsx",
                "export function List() {\n    return <ul/>\n}\n",
                "List",
                1,
                3,
            ),
            (
                "item.java",
                "class Item {\n  int cost(){ return 7; }\n}\n",
                "Item.cost",
                2,
                2,
            ),
            (
                "item.rs",
                "struct Item;\nimpl Item {\n    pub fn cost(&self) -> i32 { 7 }\n}\n",
                "Item.cost",
                3,
                3,
            ),
            (
                "item.go",
                "package q\nfunc Count() int {\n return 7\n}\n",
                "Count",
                2,
                4,
            ),
        ] {
            let found = locate(Path::new(path), text.as_bytes(), name)
                .unwrap_or_else(|e| panic!("{path}/{name}: {e}"));
            assert_eq!(found, (first, last), "{path}/{name}");
        }
        for (path, text, name) in [
            (
                "item.java",
                "class Item { int size(){ return 0; } int size(int n){ return n; } }",
                "Item.size",
            ),
            (
                "item.py",
                "def count(): return 2\ndef count(): return 3",
                "count",
            ),
            (
                "item.py",
                "class First:\n    def apply(self): pass",
                "Second.apply",
            ),
            (
                "item.py",
                "class First:\n    def apply(self): pass",
                "first.apply",
            ),
            ("item.js", "const s = 'function entry() {}';", "entry"),
        ] {
            assert!(
                locate(Path::new(path), text.as_bytes(), name).is_err(),
                "{path}/{name}"
            );
        }
    }

    #[test]
    fn omit_incomplete_or_unusable_inputs_and_never_emit_body_text() {
        let path = Path::new("m.py");
        for wrong in [
            b"def f(): pass\n\0".as_slice(),
            b"def f(): pass # \xff\n",
            b"def broken(\n",
            b"junk = 12\n",
            b"def existing(): pass\n",
        ] {
            assert!(later(path, wrong, 1).is_none());
        }
        let nested = format!("def later(): return {}10{}", "(".repeat(75), ")".repeat(75));
        assert!(later(path, nested.as_bytes(), 0).is_none());
        for size in [0, 4095, MAX_SOURCE + 1] {
            assert!(capture(&json!({}), path, size).is_none());
        }
        assert!(capture(&json!({}), Path::new("private.txt"), 85_000).is_none());
        assert!(capture(&json!({"max_lines":1000}), path, 85_000).is_none());
        assert!(capture(&json!({"start_line":1}), path, 85_000).is_none());
        for (file, source) in [
            ("m.py", "def delivery():\n    return 'private_message'"),
            (
                "m.ts",
                "export function delivery() { return 'private_message' }",
            ),
            (
                "m.js",
                "export function delivery() { return 'private_message' }",
            ),
            (
                "m.go",
                "package m\nfunc delivery() string {return \"private_message\"}\n",
            ),
            (
                "m.rs",
                "pub fn delivery() { println!(\"private_message\"); }",
            ),
            (
                "M.java",
                "class M { void delivery() { System.out.println(\"private_message\"); } }",
            ),
        ] {
            let hints = later(Path::new(file), source.as_bytes(), 0).unwrap();
            let raw = hints.to_string();
            assert!(raw.contains("delivery"), "{file}: {raw}");
            assert!(!raw.contains("private_message"), "{file}: {raw}");
        }
    }

    #[test]
    fn keep_both_ends_of_large_files_and_account_for_omitted_entries() {
        let source = (1..=120)
            .map(|i| format!("def operation_{i:03}():\n    return {i}\n"))
            .collect::<String>();
        let value = later(Path::new("operations.py"), source.as_bytes(), 0).unwrap();
        let rows = value["ranges"].as_array().unwrap();
        assert_eq!(rows.first().unwrap(), &json!(["operation_001", 1, 2]));
        assert_eq!(rows.last().unwrap(), &json!(["operation_120", 239, 2]));
        assert_eq!(value["omitted_ranges"], 120 - rows.len());
        assert!(rows.len() <= MAX_RANGES && rows.len() >= 24);
        assert!(rows.windows(2).all(|w| w[0][1].as_u64() < w[1][1].as_u64()));
        assert!(value["ranges"].to_string().chars().count() <= MAX_CHARS + 2);
    }

    #[test]
    fn metadata_never_breaks_the_page_or_splits_long_lines() {
        let row = "a\\\"b\t".repeat(30);
        let lines = std::iter::repeat_n(row.as_str(), 100)
            .collect::<Vec<_>>()
            .join("\n");
        let mut page =
            json!({"content":lines,"end_line":100,"next_start_line":101,"has_more":true});
        let room = 29_900 - page.to_string().chars().count();
        page["padding"] = json!(" ".repeat(room));
        fit(&mut page, |end| {
            Some(json!({"ranges":["X".repeat(1200)],"boundary":end}))
        })
        .unwrap();
        assert!(page.to_string().chars().count() <= 30_000);
        let count = page["end_line"].as_u64().unwrap();
        assert!(count > 1 && count < 100);
        assert_eq!(page["later_definitions"]["boundary"], count);
        assert_eq!(page["next_start_line"], count + 1);
        assert!(page["content"].as_str().unwrap().lines().all(|r| r == row));
        assert_eq!(
            page["content"].as_str().unwrap().lines().count() as u64,
            count
        );

        let mut single =
            json!({"content":"a".repeat(29_800),"end_line":1,"next_start_line":2,"has_more":true});
        let old = single.clone();
        assert!(fit(&mut single, |_| Some(json!({"ranges":["X".repeat(1200)]}))).is_none());
        assert_eq!(single, old);
    }
}
