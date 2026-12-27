//! Compare the local languages of two simple full-match validators. A changed
//! match is evidence about the pattern only, never about the intended API.
//! Only the built-in probes below can appear in an advisory.
use regex::RegexBuilder;
use std::collections::{BTreeMap, BTreeSet};
use worldbase_coding::smart_editor::ParsedFile;

const PROBES: &[&str] = &[
    "0",
    "7",
    "-7",
    "+7",
    "007",
    "7.25",
    "-0.5",
    ".5",
    "1e3",
    "1E-3",
    "1_000",
    "1,000",
    " 7",
    "7 ",
    "",
    " ",
    "a",
    "A",
    "abc",
    "ABC",
    "a7",
    "a_b",
    "a-b",
    "a.b",
    "x/y",
    "a@b.c",
    "2024-02-29",
    "12:30",
    "ab cd",
];

const _: () = assert!(PROBES.len() <= u32::BITS as usize);

/// A small common subset of Python and Rust regex syntax. No flags, escapes
/// with differing string-literal semantics, backreferences or lookarounds.
fn language(literal: &str) -> Option<u32> {
    let raw = literal.starts_with(['r', 'R']);
    let body = if raw { &literal[1..] } else { literal };
    let quote = body.chars().next()?;
    if !matches!(quote, '"' | '\'') {
        return None;
    }
    let pattern = body.strip_prefix(quote)?.strip_suffix(quote)?;
    if pattern.is_empty()
        || pattern.len() > 128
        || !pattern.is_ascii()
        || pattern.contains(['"', '\'', '\n', '\r', '^', '$', '#', '&', '~'])
        || pattern.contains("(?")
        || pattern.contains("--")
        || ["++", "*+", "?+", "}+"].iter().any(|s| pattern.contains(s))
        || (!raw && pattern.contains('\\'))
    {
        return None;
    }
    let mut in_class = false;
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' if !matches!(
                chars.next()?,
                'w' | 'd' | 's' | '.' | '+' | '-' | '/' | '(' | ')' | '[' | ']' | '\\'
            ) =>
            {
                return None
            }
            '[' if in_class => return None,
            '[' => in_class = true,
            ']' if !in_class => return None,
            ']' => in_class = false,
            _ => {}
        }
    }
    let re = RegexBuilder::new(&format!(r"\A(?:{pattern})\z"))
        .size_limit(128 * 1024)
        .dfa_size_limit(64 * 1024)
        .nest_limit(12)
        .build()
        .ok()?;
    Some(
        PROBES
            .iter()
            .enumerate()
            .fold(0, |mask, (i, p)| mask | (u32::from(re.is_match(p)) << i)),
    )
}

type Key<'a> = (bool, &'a str);
type Rules<'a> = BTreeMap<Key<'a>, (usize, &'a str)>;

// Match a module constant consumed by .fullmatch or a single direct
// re.fullmatch in a top-level function. Ambiguous identities opt out.
fn rules(file: &ParsedFile) -> Option<Rules<'_>> {
    let src = file.source.as_str();
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    if !root
        .named_children(&mut cursor)
        .any(|n| n.kind() == "import_statement" && src.get(n.byte_range()) == Some("import re"))
    {
        return None;
    }
    let mut used = BTreeSet::new();
    let mut assigned = BTreeSet::new();
    let mut ambiguous = BTreeSet::new();
    let mut found = Rules::new();
    let mut work = vec![root];
    let mut budget = 8192usize;
    while let Some(node) = work.pop() {
        budget = budget.checked_sub(1)?;
        if node.named_child_count() > budget.saturating_sub(work.len()) {
            return None;
        }
        let mut cursor = node.walk();
        work.extend(node.named_children(&mut cursor));
        if node.kind() == "wildcard_import" {
            return None;
        }
        if node.kind() == "identifier" {
            let name = src.get(node.byte_range())?;
            let parent = node.parent()?;
            // Track obvious rebinding, including parameters and imports.
            // Only count receivers of actual method calls as unambiguous.
            let receiver = parent.kind() == "attribute"
                && parent.child_by_field_name("object") == Some(node)
                && parent.parent()?.kind() == "call"
                && parent.parent()?.child_by_field_name("function") == Some(parent);
            if !receiver {
                if name == "re" {
                    if parent.kind() != "dotted_name"
                        || parent.parent()?.kind() != "import_statement"
                        || src.get(parent.parent()?.byte_range())? != "import re"
                    {
                        return None;
                    }
                } else if parent.kind() != "assignment"
                    || parent.child_by_field_name("left") != Some(node)
                    || !assigned.insert(name)
                {
                    ambiguous.insert(name);
                }
            }
            continue;
        }
        if node.kind() != "call" {
            continue;
        }
        let function = node.child_by_field_name("function")?;
        if function.kind() != "attribute" {
            continue;
        }
        let owner = function.child_by_field_name("object")?;
        if owner.kind() != "identifier" {
            continue;
        }
        let object = src.get(owner.byte_range())?;
        let attr = src.get(function.child_by_field_name("attribute")?.byte_range())?;
        if object != "re" {
            if attr == "fullmatch"
                && node.child_by_field_name("arguments")?.named_child_count() == 1
            {
                used.insert(object);
            }
            continue;
        }
        let args = node.child_by_field_name("arguments")?;
        let key = match attr {
            "compile" if args.named_child_count() == 1 => {
                let assign = node.parent()?;
                if assign.kind() != "assignment"
                    || assign.parent()?.kind() != "expression_statement"
                    || assign.parent()?.parent()?.kind() != "module"
                {
                    continue;
                }
                let id = assign.child_by_field_name("left")?;
                if id.kind() != "identifier" {
                    continue;
                }
                (true, src.get(id.byte_range())?)
            }
            "fullmatch" if args.named_child_count() == 2 => {
                let mut parent = node.parent()?;
                while !matches!(parent.kind(), "function_definition" | "lambda" | "module") {
                    parent = parent.parent()?;
                }
                if parent.kind() != "function_definition" || parent.parent()?.kind() != "module" {
                    continue;
                }
                (
                    false,
                    src.get(parent.child_by_field_name("name")?.byte_range())?,
                )
            }
            _ => continue,
        };
        let literal = args.named_child(0)?;
        if literal.kind() != "string" {
            continue;
        }
        let value = (
            literal.start_position().row + 1,
            src.get(literal.byte_range())?,
        );
        if found.insert(key, value).is_some() || found.len() > 12 {
            return None;
        }
    }
    found.retain(|(compiled, name), _| {
        !*compiled || (used.contains(name) && !ambiguous.contains(name))
    });
    Some(found)
}

pub(super) fn narrowing(original: &ParsedFile, current: &ParsedFile) -> Option<String> {
    if original.source == current.source
        || !original.source.contains("fullmatch")
        || !current.source.contains("fullmatch")
    {
        return None;
    }
    let old = rules(original)?;
    let new = rules(current)?;
    for (key, (line, after)) in new {
        let Some(&(_, before)) = old.get(&key) else {
            continue;
        };
        if before == after {
            continue;
        }
        let (Some(a), Some(b)) = (language(before), language(after)) else {
            continue;
        };
        // Require a shared positive control. An entirely different pattern
        // may simply belong to a different input domain.
        let lost = a & !b;
        if a & b == 0 || lost == 0 {
            continue;
        }
        let sample = PROBES[lost.trailing_zeros() as usize];
        return Some(format!(
            "Input compatibility check at line {line}. The edited full-match pattern no longer accepts the synthetic example {sample:?}, which matched before. Trace it through the current code. Preserve earlier behavior unless the request calls for a stricter format."
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use worldbase_coding::smart_editor::parse_file;

    fn check(a: &str, b: &str) -> Option<String> {
        let file = |s: &str| parse_file(Path::new("validator.py"), s).unwrap();
        narrowing(&file(a), &file(b))
    }

    #[test]
    fn compare_named_and_direct_predicates_without_copying_source() {
        let old = "import re\nPRIVATE_RULE = re.compile(r'[-+]?[0-9]+')\ndef parse(s):\n    return PRIVATE_RULE.fullmatch(s)\n";
        let edited = format!("# moved\n{}", old.replace("[-+]?", ""));
        let hint = check(old, &edited).unwrap();
        assert!(hint.contains("line 3") && hint.contains("-7") && !hint.contains("PRIVATE"));
        assert!(check(&edited, old).is_none());
        for (a, b, example) in [
            ("[A-Za-z]+", "[a-z]+", "\"A\""),
            (r"\d+(\.\d+)?", r"\d+", "7.25"),
            (r"[a-z_-]+", r"[a-z]+", "a_b"),
        ] {
            let stmt =
                |s: &str| format!("import re\ndef check(s):\n    return re.fullmatch(r'{s}', s)\n");
            let note = check(&stmt(a), &stmt(b)).unwrap();
            assert!(note.contains(example));
            assert!(check(&stmt(b), &stmt(a)).is_none());
        }
    }

    #[test]
    fn uncertain_or_unrelated_changes_have_no_predicate_warning() {
        let src = "import re\nV=re.compile(r'-?[0-9]+')\ndef use(x): return V.fullmatch(x)\n";
        for new in [
            src.to_string(),
            src.replace("V", "W"),
            src.replace("fullmatch", "search"),
            src.replace("re.compile", "fake.compile"),
            src.replace("import re", "import other"),
            src.replace("r'-?[0-9]+'", "expr"),
            src.replace("r'-?[0-9]+'", "r'[0-9]+', re.ASCII"),
            src.replace("-?[0-9]+", "[a-z]+"),
            src.replace("-?[0-9]+", "[0-9]{10000000}"),
            format!("{src}\nV=re.compile(r'[0-9]+')\n"),
        ] {
            assert!(check(src, &new).is_none());
        }
        for shadowed in [
            src.replace("use(x)", "use(x, V)"),
            src.replace("use(x)", "use(x, re)"),
            src.replace("def use", "V=other\ndef use"),
            src.replace("def use", "re=other\ndef use"),
            src.replace("def use", "from foo import *\ndef use"),
            src.replace("fullmatch(x)", "fullmatch(x, 2)"),
        ] {
            assert!(check(&shadowed, &shadowed.replace("-?", "")).is_none());
        }
        for unsupported in [
            r#"r"\\d++""#,
            r#"r"(?i)a""#,
            r#"r"(\d+)\1""#,
            r#"f"{rule}""#,
            r#"r"[a&&b]""#,
            r#""\d+""#,
            r#"r"[0-9]{9999999}""#,
        ] {
            assert_eq!(language(unsupported), None);
        }
    }
}
