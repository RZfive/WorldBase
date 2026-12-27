//! Compare a concrete digit guard with the signed-number requirements
//! of a separate read. Report the local check, never an execution result.
use regex::Regex;
use std::{path::Path, sync::LazyLock};
use worldbase_coding::smart_editor::{parse_file, LanguageId};

fn digit_check(call: &str) -> bool {
    static METHOD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z_]\w*\.(?:isdigit|isdecimal)\(\)$").unwrap());
    static RANGE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"^all\(\s*["']0['"]\s*<=\s*(\w+)\s*<=\s*["']9['"]\s+for\s+(\w+)\s+in\s+\w+\s*\)$"#,
        )
        .unwrap()
    });
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r#"^(?:re\.compile\(\s*r?["']\^?(?:\[0-9\]|\\d)\+\$?["']\s*\)"#,
            r#"|re\.fullmatch\(\s*r?["']\^?(?:\[0-9\]|\\d)\+\$?["']\s*,\s*\w+\s*\)"#,
            r"|/\^(?:\[0-9\]|\\d)\+\$/\.test\(\w+\))$"
        ))
        .unwrap()
    });
    call.len() <= 256
        && (METHOD.is_match(call)
            || PATTERN.is_match(call)
            || RANGE.captures(call).is_some_and(|c| c[1] == c[2]))
}

// Accept direct membership in the literal ASCII digits or in a unique
// module constant. Two occurrences mean a binding and one use. Extra
// references, shadowing, computed expressions and partial sets are skipped.
fn digit_set(call: &str, names: &[&str]) -> bool {
    static SET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"^all\(\s*(\w+)\s+in\s+("0123456789"|'0123456789'|[a-zA-Z_]\w*)\s+for\s+(\w+)\s+in\s+(\w+)\s*\)$"#,
    ).unwrap()
    });
    call.len() <= 256
        && SET.captures(call).is_some_and(|c| {
            c[1] == c[3]
                && c[1] != c[4]
                && (c[2].starts_with(['"', '\'']) || names.contains(&&c[2]))
        })
}

fn python_digit_sets(file: &worldbase_coding::smart_editor::ParsedFile) -> Vec<&str> {
    let code = file.source.as_str();
    let mut names = Vec::new();
    if file.language != LanguageId::Python || !code.contains("0123456789") {
        return names;
    }
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    for stmt in root.named_children(&mut cursor).take(128) {
        if stmt.kind() != "expression_statement" {
            continue;
        }
        let Some(assignment) = stmt.named_child(0) else {
            continue;
        };
        if assignment.kind() != "assignment" {
            continue;
        }
        let (Some(left), Some(right)) = (
            assignment.child_by_field_name("left"),
            assignment.child_by_field_name("right"),
        ) else {
            continue;
        };
        let value = &code[right.byte_range()];
        let literal = matches!(value, "\"0123456789\"" | "'0123456789'");
        // Accept this exact immutable builtin form only. Other uses or
        // definitions of the constructor leave its meaning uncertain.
        let frozen = matches!(
            value,
            "frozenset(\"0123456789\")" | "frozenset('0123456789')"
        ) && code.matches("frozenset").take(2).count() == 1;
        if left.kind() == "identifier" && (literal || frozen) {
            let name = &code[left.byte_range()];
            if code.matches(name).take(3).count() == 2 {
                names.push(name);
            }
        }
    }
    names
}

// An index-zero comparison may test a leading sign, or it may be an
// unrelated discriminator in another part of the program. Consult Python
// syntax so comments, strings and formatting cannot change that decision.
fn python_sign_guard(file: &worldbase_coding::smart_editor::ParsedFile) -> Option<bool> {
    let code = file.source.as_str();
    let plain = |value: &str| {
        let q = value.chars().next()?;
        if !matches!(q, '"' | '\'') {
            return None;
        }
        let contents = value.strip_prefix(q)?.strip_suffix(q)?;
        Some(
            !contents.is_empty()
                && contents
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_'),
        )
    };
    let mut stack = vec![file.tree.root_node()];
    while let Some(node) = stack.pop() {
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
        match node.kind() {
            "comparison_operator" => {
                let mut c = node.walk();
                let first = node.named_children(&mut c).any(|item| {
                    item.kind() == "subscript"
                        && item
                            .child_by_field_name("subscript")
                            .is_some_and(|n| code.get(n.byte_range()) == Some("0"))
                });
                if !first {
                    continue;
                }
                if node.named_child_count() != 2 {
                    return Some(true);
                }
                let left = node.named_child(0)?;
                let other = if left.kind() == "subscript" {
                    node.named_child(1)?
                } else {
                    left
                };
                if other.kind() != "string" || !plain(code.get(other.byte_range())?)? {
                    return Some(true);
                }
            }
            "call" => {
                let fun = node.child_by_field_name("function")?;
                if fun.kind() == "attribute"
                    && code.get(fun.child_by_field_name("attribute")?.byte_range())? == "startswith"
                {
                    let args = node.child_by_field_name("arguments")?;
                    let prefix = args.named_child(0)?;
                    if prefix.kind() != "string" || !plain(code.get(prefix.byte_range())?)? {
                        return Some(true);
                    }
                }
            }
            _ => {}
        }
    }
    Some(false)
}

pub(in super::super) fn probe(path: &str, code: &str, lines: (usize, usize)) -> Option<String> {
    if code.len() > 32_768 || !code.contains('(') {
        return None;
    }
    // A sliced magnitude, sign branch, split lexer or a signed pattern can
    // already account for the sign. Prefer silence in ambiguous cases.
    if [
        ".lstrip(",
        ".removeprefix(",
        ".startsWith(",
        ".slice(1",
        ".substring(1",
        "[:1]",
        "-?",
        "+-",
        "-+",
        "case '-'",
        "case \"-\"",
    ]
    .iter()
    .any(|s| code.contains(s))
    {
        return None;
    }
    let file = parse_file(Path::new(path), code).ok()?;
    if file.has_syntax_errors()
        || !matches!(
            file.language,
            LanguageId::Python | LanguageId::JavaScript | LanguageId::TypeScript | LanguageId::Tsx
        )
    {
        return None;
    }
    let root = file.tree.root_node();
    if root.descendant_count() > 16_384 {
        return None;
    }
    if file.language == LanguageId::Python {
        if (code.contains('[') || code.contains("startswith")) && python_sign_guard(&file)? {
            return None;
        }
    } else if [".startswith(", "[0] ==", "[0]==", "[0] in "]
        .iter()
        .any(|s| code.contains(s))
    {
        return None;
    }
    let names = python_digit_sets(&file);
    let slices = code.contains("[1:");
    let mut found = None;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if matches!(node.kind(), "call" | "call_expression") {
            let call = code.get(node.byte_range())?;
            // A caller may strip the sign before invoking the predicate.
            // An unrelated function slicing a collection need not hide it.
            if slices && call.contains("[1:") {
                return None;
            }
            if found.is_none()
                && (digit_check(call)
                    || (file.language == LanguageId::Python && digit_set(call, &names)))
            {
                if slices {
                    let mut scope = node;
                    while scope.kind() != "function_definition" {
                        scope = scope.parent()?;
                    }
                    if code[scope.byte_range()].contains("[1:") {
                        return None;
                    }
                }
                found = Some(node.start_position().row + 1);
                if !slices {
                    break;
                }
            }
        }
        let mut c = node.walk();
        stack.extend(node.named_children(&mut c));
    }
    let line = found?;
    let (signed, digits) = lines;
    Some(format!("Digit check on line {line}. A full digit match accepts 23 but rejects -23. Specification lines {signed} and {digits} distinguish signed values and digit syntax. Trace -23 at each use of this check. If signed inputs are required, validate an optional sign and a nonempty digit magnitude consistently. Preserve lone signs and explicitly unsigned input rules. Recheck the actual entry point before finishing."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_actual_literal_checks_receive_probes() {
        for (path, body) in [
            ("clock.py", "return s.isdecimal()"),
            ("count.py", r#"return all("0" <= ch <= "9" for ch in s)"#),
            ("part.py", r"return re.fullmatch(r'\d+', s)"),
            ("parse.py", r#"return re.compile(r"[0-9]+")"#),
        ] {
            let note = probe(
                path,
                &format!("def private_marker(s):\n    {body}\n"),
                (5, 8),
            )
            .unwrap();
            assert!(
                note.contains("line 2")
                    && note.contains("5 and 8")
                    && !note.contains("private_marker")
            );
        }
        assert!(probe(
            "v.ts",
            r"const isValid = (v:string) => /^\d+$/.test(v)",
            (1, 1)
        )
        .is_some());
    }

    #[test]
    fn digit_sets_are_literal_unambiguous_and_local_to_the_check() {
        let src = "ALLOWED = '0123456789'\n\
                   def valid(t):\n    return len(t) > 0 and all(c in ALLOWED for c in t)\n\
                   def data(rows):\n    return rows[1:]\n";
        for code in [
            src.to_owned(),
            src.replace("in ALLOWED", "in '0123456789'"),
            src.replace("all(c in ALLOWED for c in t)", "t.isdigit()"),
        ] {
            let note = probe("input.py", &code, (2, 4)).unwrap();
            assert!(note.contains("line 3") && !note.contains("ALLOWED"));
        }
        for code in [
            src.replace("0123456789", "0123456789-"),
            src.replace("c in ALLOWED", "q in ALLOWED"),
            src.replace("c in ALLOWED", "c in UNKNOWN"),
            src.replace("valid(t)", "valid(t, ALLOWED)"),
            src.replace("return len", "t = t[1:]\n    return len"),
            src.replace("return rows[1:]", "return valid(rows[1:])"),
            src.replace("return len", "return t.startswith('-') or len"),
            format!("{src}\nALLOWED = '678'\n"),
        ] {
            assert!(probe("input.py", &code, (2, 4)).is_none(), "{code}");
        }
    }

    #[test]
    fn a_frozen_character_set_must_have_unambiguous_literal_contents() {
        let src = "SYMBOLS = frozenset('0123456789')\ndef read(x):\n    return all(z in SYMBOLS for z in x)\n";
        let note = probe("input.py", src, (2, 4)).unwrap();
        assert!(note.contains("line 3") && !note.contains("SYMBOLS"));
        for code in [
            src.replace("frozenset", "custom"),
            src.replace("frozenset", "set"),
            src.replace("789", "789-"),
            format!("from external import frozenset\n{src}"),
            format!("def frozenset(x): return x + '-'\n{src}"),
        ] {
            assert!(probe("input.py", &code, (2, 4)).is_none());
        }
    }

    #[test]
    fn unrelated_dispatch_does_not_mask_a_digit_only_validator() {
        let body = "def valid(s):\n    return s.isascii() and s.isdigit()\n";
        for predicate in [
            "job[0] == 'send'",
            "job[0]  ==  'send'",
            "job [ 0 ]=='send'",
            "'send' == job[0]",
            "job.startswith('send')",
            "True  # job[0] == '-'",
        ] {
            let code = format!("{body}def route(job):\n    return {predicate}\n");
            let hint = probe("helper.py", &code, (4, 9)).unwrap();
            assert!(hint.contains("line 2") && !hint.contains("job"));
        }
        for guard in [
            "s[0]=='-'",
            "s [ 0 ]  ==  '+'",
            "'-' == s[0]",
            "s[0] in '+-'",
            "s[0] in signs",
            "s[0] == MARK",
            "s.startswith(('-', '+'))",
            "s.startswith(marker)",
            r"s[0] == '\x2d'",
        ] {
            let code = format!("def valid(s):\n    return ({guard}) or s.isdigit()\n");
            assert!(probe("helper.py", &code, (4, 9)).is_none(), "{guard}");
        }
    }

    #[test]
    fn skip_already_handled_signs_comments_and_partial_matches() {
        for body in [
            "return s[1:].isdigit() if s.startswith('-') else s.isdigit()",
            "return s.lstrip('-').isdecimal()",
            "return 's.isdigit()'",
            "return s[1:].isdigit()",
            "return re.fullmatch(r'-?[0-9]+',s)",
            "return re.search(r'[0-9]+',s)",
            "return s.isdigit(",
            "return all('0' <= a <= '9' for b in text)",
            "return True # ignored.isdigit()",
        ] {
            assert!(
                probe("v.py", &format!("def parse(s):\n    {body}"), (1, 2)).is_none(),
                "{body}"
            );
        }
        assert!(probe("v.js", r"const t = s => /[0-9]+/.test(s)", (1, 1)).is_none());
    }
}
