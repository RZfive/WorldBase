//! Compare literal result types with an original function contract.
//! Do not execute conversions, trust a rewritten docstring or expose data.
use super::{BTreeMap, Function, ParsedFile};

use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Copy, PartialEq)]
enum ResultKind {
    Number,
    Text,
}

// A parameter that is a number says nothing about the result. Require
// result wording, and ignore formatted identifiers or mixed-type prose.
fn documented_number(doc: &str) -> bool {
    static RESULT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:returns?|compute|calculate|find|output|produce)\s+",
            r"(?:(?:a|an|the|minimum|maximum|largest|smallest|positive|negative)\s+){0,3}",
            r"(?:number|integer)\b|\bas an integer\b)|(?:返回|求出|计算)(?:最大|最小)?(?:整数|数值)"
        ))
        .unwrap()
    });
    static FORMAT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:str|strings?|text|serial|code|id|identifier|format(?:ted)?|",
            r"leading|zeros?|padded|padding|tuple|dictionary|optionally)\b)",
            r"|编号|字符串|文本|格式|补零|前导"
        ))
        .unwrap()
    });
    doc.len() <= 4096 && RESULT.is_match(doc) && !FORMAT.is_match(doc)
}

pub(super) fn wrong_type(
    original: &ParsedFile,
    current: &ParsedFile,
    old: &BTreeMap<(&str, &str), Function>,
) -> Option<String> {
    let mut expected = BTreeMap::new();
    let root = original.tree.root_node();
    let mut c = root.walk();
    for f in root
        .named_children(&mut c)
        .filter(|n| n.kind() == "function_definition")
    {
        let name = original
            .source
            .get(f.child_by_field_name("name")?.byte_range())?;
        if !old.get(&("", name)).is_some_and(|v| v.stub) {
            continue;
        }
        let kind = if let Some(annotation) = f.child_by_field_name("return_type") {
            match original.source.get(annotation.byte_range())? {
                "str" => ResultKind::Text,
                "int" | "float" => ResultKind::Number,
                _ => continue,
            }
        } else {
            let first = f.child_by_field_name("body")?.named_child(0)?;
            let Some(doc) = first.named_child(0).filter(|n| n.kind() == "string") else {
                continue;
            };
            if first.kind() != "expression_statement"
                || !documented_number(original.source.get(doc.byte_range())?)
            {
                continue;
            }
            ResultKind::Number
        };
        expected.insert(name, kind);
    }
    if expected.is_empty() {
        return None;
    }
    let root = current.tree.root_node();
    let mut c = root.walk();
    let mut budget = 8192usize;
    for f in root
        .named_children(&mut c)
        .filter(|n| n.kind() == "function_definition")
    {
        let name = current
            .source
            .get(f.child_by_field_name("name")?.byte_range())?;
        let Some(&kind) = expected.get(name) else {
            continue;
        };
        let mut stack = vec![f.child_by_field_name("body")?];
        while let Some(node) = stack.pop() {
            budget = budget.checked_sub(1)?;
            let mut c = node.walk();
            match node.kind() {
                "class_definition" | "function_definition" | "lambda" => continue,
                "return_statement" if node.named_child_count() == 1 => {}
                _ => {
                    stack.extend(node.named_children(&mut c));
                    continue;
                }
            }
            let expr = node.named_child(0)?;
            let mut values = vec![expr];
            if expr.kind() == "conditional_expression" && expr.named_child_count() == 3 {
                values = vec![expr.named_child(0)?, expr.named_child(2)?];
            }
            for value in values {
                let raw = current.source.get(value.byte_range())?;
                let message = match (kind, value.kind()) {
                    (ResultKind::Number, "string") if raw.starts_with(['\'', '"'])
                        && raw.trim_matches(['\'', '"']).parse::<f64>().is_ok_and(f64::is_finite) =>
                        "The original API suggests a numeric result, but this path returns a quoted number.",
                    (ResultKind::Number, "call") if value.child_by_field_name("function")
                        .and_then(|n| current.source.get(n.byte_range()))
                        .is_some_and(|s| matches!(s, "''.join" | "\"\".join")) =>
                        "The original API suggests a numeric result, but joining strings produces text.",
                    (ResultKind::Text, "integer" | "float") =>
                        "The original return annotation specifies text, but this path returns a numeric literal.",
                    _ => continue,
                };
                let line = value.start_position().row + 1;
                return Some(format!("Return type check at line {line}. {message} Check both type and value on ordinary and boundary inputs. Preserve any required formatting or intentional fallback."));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::{check, Review};

    #[test]
    fn report_text_in_numeric_paths_by_line_only() {
        let before = "def total(xs):\n    'Compute the maximum integer from the group.'\n    pass";
        for (row, expr) in [
            (2, "return '4321'"),
            (2, "return ''.join(xs)"),
            (3, "if not xs:\n        return '0'\n    return int(xs[0])"),
            (2, "return as_text if xs else '12'"),
        ] {
            let code = format!("def total(xs):\n    {expr}");
            let Some(Review::Advisory(note)) = check("scale.py", before, &code) else {
                panic!("{expr}");
            };
            assert!(note.contains("numeric") && note.contains(&format!("line {row}")));
            assert!(!note.contains("4321") && !note.contains("total") && !note.contains("xs"));
        }
        for description in [
            "Return the reading as an integer.",
            "Find the smallest number available.",
            "返回整数。",
        ] {
            let spec = format!("def measure(x):\n    '{description}'\n    ...");
            assert!(check("calc.py", &spec, "def measure(x): return '21'").is_some());
        }
    }

    #[test]
    fn respect_explicit_types_formatting_and_separate_scopes() {
        let before = "def calc(x):\n    'Calculate a number.'\n    pass";
        for code in [
            "def calc(x): return 0",
            "def calc(x): return int(''.join(x))",
            "def calc(x):\n    def inner(): return '42'\n    return int(inner())",
            "def calc(x): return 'not available'",
            "def calc(x): return 3\ndef other(): return '42'",
        ] {
            assert!(check("a.py", before, code).is_none(), "{code}");
        }
        for spec in [
            "def calc(x) -> str: pass",
            "def calc(x) -> int | str: pass",
            "def calc(x):\n    'Find the smallest number and return it as text.'\n    pass",
            "def calc(x):\n    'Return an integer identifier preserving leading zeros.'\n    pass",
            "def calc(x):\n    'Return a number as a string.'\n    pass",
            "def calc(x):\n    'Check if an integer is even.'\n    pass",
            "def calc(x): return 10",
        ] {
            assert!(
                check("a.py", spec, "def calc(x): return '42'").is_none(),
                "{spec}"
            );
        }
        let Some(Review::Advisory(note)) =
            check("a.py", "def calc(x) -> str: pass", "def calc(x): return 3")
        else {
            panic!("missed an annotated text result");
        };
        assert!(note.contains("text") && note.contains("numeric"));
        assert!(check(
            "a.py",
            "def calc(x) -> int: pass",
            "def calc(x): return '42'"
        )
        .is_some());
    }
}
