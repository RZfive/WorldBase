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

pub(in super::super) fn probe(path: &str, code: &str, lines: (usize, usize)) -> Option<String> {
    if code.len() > 32_768 || !code.contains('(') {
        return None;
    }
    // A sliced magnitude, sign branch, split lexer or a signed pattern can
    // already account for the sign. Prefer silence in ambiguous cases.
    if [
        ".lstrip(",
        ".removeprefix(",
        ".startswith(",
        ".startsWith(",
        "[1:",
        ".slice(1",
        ".substring(1",
        "[:1]",
        "-?",
        "+-",
        "-+",
        "[0] ==",
        "[0]==",
        "[0] in ",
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
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if matches!(node.kind(), "call" | "call_expression")
            && digit_check(code.get(node.byte_range())?)
        {
            let line = node.start_position().row + 1;
            let (signed, digits) = lines;
            return Some(format!("Digit check on line {line}. A full digit match accepts 23 but rejects -23. Specification lines {signed} and {digits} distinguish signed values and digit syntax. Trace -23 at each use of this check. If signed inputs are required, validate an optional sign and a nonempty digit magnitude consistently. Preserve lone signs and explicitly unsigned input rules. Recheck the actual entry point before finishing."));
        }
        let mut c = node.walk();
        stack.extend(node.named_children(&mut c));
    }
    None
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
