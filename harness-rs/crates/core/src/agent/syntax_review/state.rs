//! Small, advisory checks for state that can unintentionally survive a call
//! or connect independent rows. Only return facts about syntax and locations.
use worldbase_coding::smart_editor::{LanguageId, ParsedFile};

pub(super) fn aliasing(file: &ParsedFile, before: &str) -> Option<String> {
    let python = file.language == LanguageId::Python;
    if !python
        && !matches!(
            file.language,
            LanguageId::TypeScript | LanguageId::Tsx | LanguageId::JavaScript
        )
    {
        return None;
    }
    let source = file.source.as_str();
    if (!python && !source.contains("fill"))
        || (python
            && !source.contains('*')
            && !source.contains('=')
            && !source.contains("fromkeys"))
    {
        return None;
    }
    let mut left = 8192usize;
    let mut stack = vec![file.tree.root_node()];
    while let Some(node) = stack.pop() {
        left = left.checked_sub(1)?;
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
        let kind = match node.kind() {
            "default_parameter" | "typed_default_parameter" if python => {
                let Some(value) = node.child_by_field_name("value") else {
                    continue;
                };
                if !matches!(
                    value.kind(),
                    "list"
                        | "dictionary"
                        | "set"
                        | "list_comprehension"
                        | "dictionary_comprehension"
                        | "set_comprehension"
                ) {
                    continue;
                }
                "A mutable default is created once. Check two calls that omit the argument, mutating the first result before the second call."
            }
            "binary_operator" if python => {
                let op = node.child_by_field_name("operator")?;
                if source.get(op.byte_range())? != "*" {
                    continue;
                }
                let a = node.child_by_field_name("left")?;
                let b = node.child_by_field_name("right")?;
                let (items, count) = if a.kind() == "list" { (a, b) } else { (b, a) };
                if items.kind() != "list" || matches!(source.get(count.byte_range())?, "0" | "1") {
                    continue;
                }
                let mut c = items.walk();
                if !items.named_children(&mut c).any(|item| {
                    if matches!(
                        item.kind(),
                        "list" | "dictionary" | "set" | "list_comprehension"
                    ) {
                        return true;
                    }
                    item.kind() == "binary_operator"
                        && item
                            .child_by_field_name("left")
                            .is_some_and(|left| left.kind() == "list")
                        && item
                            .child_by_field_name("operator")
                            .and_then(|op| source.get(op.byte_range()))
                            == Some("*")
                }) {
                    continue;
                }
                "Repeating a list reuses references to its mutable elements. Check whether mutating the first row also changes a different row."
            }
            "call" if python => {
                let f = node.child_by_field_name("function")?;
                if source.get(f.byte_range())? != "dict.fromkeys" {
                    continue;
                }
                let args = node.child_by_field_name("arguments")?;
                if args.named_child_count() != 2
                    || !matches!(args.named_child(1)?.kind(), "list" | "dictionary" | "set")
                {
                    continue;
                }
                "dict.fromkeys reuses one mutable value. Check an update to just one of two keys."
            }
            "call_expression" if !python => {
                let callee = node.child_by_field_name("function")?;
                if callee.kind() != "member_expression"
                    || callee
                        .child_by_field_name("property")
                        .and_then(|prop| source.get(prop.byte_range()))
                        != Some("fill")
                {
                    continue;
                }
                let receiver = callee.child_by_field_name("object")?;
                let creator = match receiver.kind() {
                    "new_expression" => receiver.child_by_field_name("constructor"),
                    "call_expression" => receiver.child_by_field_name("function"),
                    _ => None,
                };
                if creator.and_then(|n| source.get(n.byte_range())) != Some("Array") {
                    continue;
                }
                let Some(size) = receiver.child_by_field_name("arguments") else {
                    continue;
                };
                if size.named_child_count() != 1
                    || matches!(source.get(size.named_child(0)?.byte_range())?, "0" | "1")
                {
                    continue;
                }
                let args = node.child_by_field_name("arguments")?;
                if args.named_child_count() != 1
                    || !matches!(args.named_child(0)?.kind(), "array" | "object")
                {
                    continue;
                }
                "Array.fill stores a single reference in every slot. Check whether an edit to one element changes another."
            }
            _ => continue,
        };
        let region = source.get(node.byte_range())?;
        if region.len() > 2048 || before.contains(region) {
            continue;
        }
        return Some(format!(
            "Line {}. {kind} If distinct values are required, create them independently. Keep intentional sharing. No code ran.",
            node.start_position().row + 1
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use worldbase_coding::smart_editor::parse_file;

    fn review(path: &str, src: &str, before: &str) -> Option<String> {
        let file = parse_file(Path::new(path), src).unwrap();
        assert!(!file.has_syntax_errors());
        aliasing(&file, before)
    }

    #[test]
    fn flag_new_aliases_in_python_and_ecmascript_only() {
        for (ext, src, hint) in [
            (
                "a.py",
                "def push(item, result=[]):\n    result.append(item)",
                "mutable default",
            ),
            (
                "a.py",
                "def push(item, opts: dict = {}): pass",
                "mutable default",
            ),
            ("a.py", "labels = dict.fromkeys(keys, [])", "fromkeys"),
            (
                "a.py",
                "rows = [[0] * columns] * row_count",
                "reuses references",
            ),
            ("a.py", "rows = n * [{}]", "reuses references"),
            ("a.js", "const rows = Array(8).fill({})", "single reference"),
            (
                "a.ts",
                "const cells = new Array(private_value).fill([])",
                "single reference",
            ),
            (
                "a.tsx",
                "const cells = new Array(2).fill({ active: false })",
                "single reference",
            ),
        ] {
            let finding = review(ext, src, "").unwrap_or_else(|| panic!("{src}"));
            assert!(finding.contains(hint) && !finding.contains("private_value"));
            assert!(review(ext, src, src).is_none());
        }
    }

    #[test]
    fn ignore_factories_primitives_text_and_unrelated_methods() {
        for (path, src) in [
            (
                "a.py",
                "def push(item, result=None): return [] if result is None else result",
            ),
            ("a.py", "v = [0] * n\nrows = [[0] * n for _ in range(4)]"),
            ("a.py", "v = ['[]'] * n\nrows = [[]] * 1"),
            ("a.py", "d = {k:[] for k in keys}"),
            ("a.py", "s = 'def f(x=[]): pass'\n# dict.fromkeys(keys, [])"),
            ("a.js", "const a = new Array(n).fill(0)"),
            ("a.ts", "const a = new Array(1).fill({})"),
            ("a.js", "const a = Array.from({length: n}, () => [])"),
            ("a.js", "const a = Something(n).fill([])"),
            ("a.js", "const a = Array(n).fill()"),
            ("a.js", "const a = 'Array(n).fill([])'"),
        ] {
            assert!(review(path, src, "").is_none(), "{src}");
        }
    }
}
