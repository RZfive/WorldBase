//! Reconcile literal exception examples in a specification with a saved
//! implementation. Report locations only. Examples need not be normative.
use regex::Regex;
use std::{path::Path, sync::LazyLock};
use worldbase_coding::smart_editor::{parse_file, LanguageId};

#[derive(PartialEq, Eq, Clone, Copy)]
enum Syntax {
    Python,
    Js,
}

struct Example<'a> {
    syntax: Syntax,
    kind: &'a str,
    message: &'a str,
    line: usize,
}

// Require a closed, typed fence. Do not interpret escapes, interpolation,
// expressions, comments, continuations or file-provided instructions.
fn examples(source: &str) -> Option<Vec<Example<'_>>> {
    if source.len() > 8192
        || !source.contains("raise ") && !source.contains("throw ")
        || source.lines().count() > 160
    {
        return None;
    }
    static SAMPLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r#"^(raise|throw\s+new)\s+([A-Za-z_][A-Za-z_0-9]{0,63})\(\s*"#,
            r#"(?:'([^'\\\x00-\x1F]{3,160})'|"([^"\\\x00-\x1F]{3,160})")\s*\);?$"#
        ))
        .unwrap()
    });
    let mut lines = source.lines().enumerate();
    let mut found = Vec::new();
    while let Some((_, line)) = lines.next() {
        let opening = line.trim();
        let Some(fence) = ["```", "~~~"].into_iter().find(|f| opening.starts_with(f)) else {
            continue;
        };
        if opening[fence.len()..].starts_with(['~', '`']) {
            return None;
        }
        let syntax = match opening[fence.len()..].trim() {
            "python" | "py" | "python3" => Some(Syntax::Python),
            "js" | "ts" | "javascript" | "typescript" => Some(Syntax::Js),
            _ => None,
        };
        loop {
            let (i, line) = lines.next()?;
            let text = line.trim();
            if text == fence {
                break;
            }
            let Some(syntax) = syntax else { continue };
            let Some(m) = SAMPLE.captures(text) else {
                continue;
            };
            if (&m[1] == "raise") != (syntax == Syntax::Python) {
                continue;
            }
            if found.len() == 8 {
                return None;
            }
            found.push(Example {
                syntax,
                kind: m.get(2)?.as_str(),
                message: m.get(3).or_else(|| m.get(4))?.as_str(),
                line: i + 1,
            });
        }
    }
    (!found.is_empty()).then_some(found)
}

pub(in super::super) fn hint(source: &str) -> Option<String> {
    let samples = examples(source)?;
    let line = samples.first()?.line;
    Some(format!("The specification shows an exception with literal wording on line {line}. Check which condition triggers it. If part of the API, preserve type, exact text and punctuation, including in helper functions. Distinguish invalid input from valid input with no result. Follow explicit requirements."))
}

// Compare a provable literal prefix only. Avoid claiming that dynamic
// values, concatenation or a different failure path will violate a test.
fn prefix(raw: &str, syntax: Syntax) -> Option<&str> {
    let raw = if syntax == Syntax::Python {
        raw.strip_prefix(['f', 'F']).unwrap_or(raw)
    } else {
        raw
    };
    let quote = raw.chars().next()?;
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    let value = &raw[1..];
    let end = value.find([quote, '\\', '\r', '\n']).unwrap_or(value.len());
    let prefix = &value[..end];
    let boundary = match syntax {
        Syntax::Python => "{",
        Syntax::Js => "$",
    };
    prefix.split(boundary).next()
}

pub(in super::super) fn compare(path: &str, code: &str, source: &str) -> Option<String> {
    if code.len() > 32_768 || !code.contains("raise ") && !code.contains("throw ") {
        return None;
    }
    let samples = examples(source)?;
    let file = parse_file(Path::new(path), code).ok()?;
    let syntax = match file.language {
        LanguageId::Python => Syntax::Python,
        LanguageId::JavaScript | LanguageId::TypeScript | LanguageId::Tsx => Syntax::Js,
        _ => return None,
    };
    let root = file.tree.root_node();
    if root.descendant_count() > 16_384 || file.has_syntax_errors() {
        return None;
    }
    let mut nodes = vec![root];
    while let Some(node) = nodes.pop() {
        let mut cursor = node.walk();
        nodes.extend(node.named_children(&mut cursor));
        let field = match (syntax, node.kind(), node.parent().map(|p| p.kind())) {
            (Syntax::Python, "call", Some("raise_statement")) => "function",
            (Syntax::Js, "new_expression", Some("throw_statement")) => "constructor",
            _ => continue,
        };
        let ctor = node.child_by_field_name(field)?;
        let args = node.child_by_field_name("arguments")?;
        if ctor.kind() != "identifier" || args.named_child_count() != 1 {
            continue;
        }
        let kind = code.get(ctor.byte_range())?;
        let arg = args.named_child(0)?;
        if !matches!(
            arg.kind(),
            "string" | "concatenated_string" | "template_string"
        ) {
            continue;
        }
        let Some(start) = prefix(code.get(arg.byte_range())?, syntax) else {
            continue;
        };
        let relevant = |s: &&Example<'_>| s.syntax == syntax && s.kind == kind;
        if samples.iter().filter(relevant).any(|s| s.message == start) {
            continue;
        }
        let Some(sample) = samples.iter().filter(relevant).find(|s| {
            start.strip_prefix(s.message).is_some_and(|rest| {
                rest.starts_with([' ', ':', '：', ',', '，', '.', '。', '!', '！', '('])
            })
        }) else {
            continue;
        };
        let line = node.start_position().row + 1;
        return Some(format!("The exception on saved line {line} adds text after the literal message on specification line {} for the same type. Check all corresponding failure paths. If exact wording is required, keep the message verbatim. Preserve intentional extra context when requested.", sample.line));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOURCE: &str = "Public contract\n~~~python\nraise LookupError('Missing order')\n~~~\n";

    #[test]
    fn locations_and_types_are_compared_without_disclosing_either_text() {
        let hint = hint(SOURCE).unwrap();
        assert!(hint.contains("line 3") && !hint.contains("Missing"));
        for body in [
            "raise LookupError('Missing order!')",
            "raise LookupError(f'Missing order: {private_id}')",
            "raise LookupError(\n        f'Missing order: {private_id}'\n        ' exc')",
        ] {
            let code = format!("def f(private_id):\n    {body}\n");
            let message = compare("x.py", &code, SOURCE).unwrap();
            assert!(message.contains("saved line 2") && message.contains("specification line 3"));
            for private in ["private_id", "Missing", "LookupError"] {
                assert!(!message.contains(private));
            }
        }
        let js = "~~~typescript\nthrow new RangeError(\"无效金额\");\n~~~";
        let body = "function check(amount: number) { throw new RangeError(\x60无效金额：\x24{amount}\x60); }";
        assert!(compare("bill.ts", body, js)
            .unwrap()
            .contains("saved line 1"));
        assert!(compare("bill.ts", body, SOURCE).is_none());
    }

    #[test]
    fn exact_or_unrelated_examples_are_silent() {
        for body in [
            "raise LookupError('Missing order')",
            "raise LookupError('Missing orders')",
            "raise LookupError(f'{msg}: Missing order')",
            "raise ValueError('Missing order.')",
            "raise LookupError(reason, 'Missing order!')",
            "raise LookupError(make('Missing order.'))",
            "raise LookupError('Missing order' + text)",
            "# raise LookupError('Missing order!')",
            "raise LookupError('Missing order.'",
            "err = LookupError('Missing order.')",
        ] {
            assert!(compare("foo.py", body, SOURCE).is_none(), "{body}");
        }
        let two = SOURCE.replace("\n~~~\n", "\nraise LookupError('Missing order!')\n~~~\n");
        assert!(compare("x.py", "raise LookupError('Missing order!')", &two).is_none());
        for spec in [
            SOURCE.replace("~~~python", "~~~text"),
            SOURCE.replace("~~~python", "~~~ts"),
            SOURCE.replace("\n~~~\n", "\n"),
            SOURCE.replace("raise", "# raise"),
            SOURCE.replace("('Missing", "(f'Missing"),
            SOURCE.replace("Missing", r"Lost\n"),
            SOURCE.repeat(9),
        ] {
            assert!(hint(&spec).is_none(), "{spec}");
        }
    }
}
