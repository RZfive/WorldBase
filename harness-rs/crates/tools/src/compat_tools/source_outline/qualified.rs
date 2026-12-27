//! Disambiguate names against the same syntax tree used by symbol reads.
//! A qualified name still has to identify exactly one declaration in that
//! file. Overloads, repeated definitions and aliases are never guessed.
use super::{declaration, indexable, ParsedFile, SymbolEntry, MAX_SOURCE};
use std::collections::{HashMap, HashSet};
use worldbase_search::GrepHit;

fn qualified(entry: &SymbolEntry) -> Option<String> {
    if entry.parent_path.is_empty() || !declaration(entry) {
        return None;
    }
    let name = format!("{}.{}", entry.parent_path.join("."), entry.name);
    (name.len() <= 256).then_some(name)
}

fn unique_names<'a>(symbols: impl Iterator<Item = &'a SymbolEntry>) -> Vec<(usize, String)> {
    let mut seen = HashMap::new();
    let mut names = vec![];
    for item in symbols {
        if let Some(name) = qualified(item) {
            seen.entry(name.clone())
                .and_modify(|b| *b = false)
                .or_insert(true);
            names.push((item.line(), name));
        }
    }
    names.retain(|(_, name)| seen[name]);
    names
}

// Only add identifiers for the requested leaf. Keep the existing line
// numbers for cases where no qualified name can resolve the ambiguity.
pub(super) fn choices(symbols: &[SymbolEntry], leaf: &str) -> String {
    let mut options = Vec::new();
    let mut bytes = 0;
    for (_, name) in unique_names(symbols.iter().filter(|s| s.name == leaf)) {
        bytes += name.len() + 3;
        if bytes > 1_200 || options.len() >= 12 {
            break;
        }
        options.push(name);
    }
    if options.is_empty() {
        String::new()
    } else {
        format!(" Unique symbols: {}", serde_json::json!(options))
    }
}

// A search can return several unrelated methods named "save". Limit
// hints to repeated declaration names on distinct matching lines. We do
// not infer the receiver of a call, traverse imports or read another file.
pub(in crate::compat_tools) fn matches(
    file: &ParsedFile,
    hits: &[GrepHit],
) -> Vec<(usize, String)> {
    if hits.len() < 2
        || file.source.len() as u64 > MAX_SOURCE
        || file.source.contains(['\0', '\u{fffd}'])
        || !indexable(file)
    {
        return Vec::new();
    }
    let symbols = file.symbols();
    let lines: HashSet<_> = hits.iter().map(|h| h.line).collect();
    let mut by_line = HashMap::new();
    let mut repeated = HashMap::new();
    for s in &symbols {
        if lines.contains(&(s.line() as u64)) && declaration(s) {
            *by_line.entry(s.line()).or_insert(0usize) += 1;
            *repeated.entry(s.name.as_str()).or_insert(0usize) += 1;
        }
    }
    // Include declarations outside the matches when determining uniqueness.
    let mut names = unique_names(
        symbols
            .iter()
            .filter(|s| repeated.get(s.name.as_str()).is_some_and(|&n| n > 1)),
    );
    names.retain(|(line, _)| by_line.get(line) == Some(&1));
    names
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compat_tools::source_outline::{locate, parse};
    use std::path::Path;

    #[test]
    fn ambiguous_replies_list_only_unique_qualified_names_in_source_order() {
        let text = "class Earlier:\n    @staticmethod\n    def save(): return 'private'\nclass Second:\n    def save(self): pass\n    def hidden(self): pass\nclass Third:\n    def save(self): pass\n    def save(self): pass\n";
        let err = locate(Path::new("a.py"), text.as_bytes(), "save")
            .unwrap_err()
            .to_string();
        assert!(err.contains("lines 2 and 5"));
        assert!(err.ends_with(r#"Unique symbols: ["Earlier.save","Second.save"]"#));
        for field in ["private", "Third", "hidden", "staticmethod"] {
            assert!(!err.contains(field));
        }
        let err = locate(Path::new("a.py"), text.as_bytes(), "Third.save")
            .unwrap_err()
            .to_string();
        assert!(!err.contains("Unique symbols"));
        assert_eq!(
            locate(Path::new("a.py"), text.as_bytes(), "Earlier.save").unwrap(),
            (2, 3)
        );
    }

    #[test]
    fn bounded_alternatives_handle_unicode_and_are_unambiguous_in_java_and_python() {
        for (path, code, name, n) in [
            (
                "X.java",
                "class A { void run(){} void run(int i){} }\nclass B { void run(){} }",
                "run",
                1,
            ),
            (
                "a.py",
                "class 甲:\n    def 保存(self): pass\nclass 乙:\n    def 保存(self): pass",
                "保存",
                2,
            ),
        ] {
            let file = parse(Path::new(path), code.as_bytes()).unwrap();
            let choices = choices(&file.symbols(), name);
            let options: Vec<String> =
                serde_json::from_str(choices.strip_prefix(" Unique symbols: ").unwrap()).unwrap();
            assert_eq!(options.len(), n);
            for symbol in options {
                assert!(locate(Path::new(path), code.as_bytes(), &symbol).is_ok());
            }
        }
        let many = (0..40)
            .map(|i| format!("class Type{i}:\n    def save(self): pass\n"))
            .collect::<String>();
        let file = parse(Path::new("a.py"), many.as_bytes()).unwrap();
        let choices = choices(&file.symbols(), "save");
        assert_eq!(choices.matches(".save").count(), 12);
        assert!(!choices.contains("Type12."));
        assert!(choices.len() < 1300);
    }
}
