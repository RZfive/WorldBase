//! Review one narrow index-flow hazard. A scan stops on a delimiter and
//! both a branch and the common loop tail then advance past it. Only
//! report source positions. Intentional skips and dialects are possible.
use worldbase_coding::smart_editor::{parse_file, LanguageId, ParsedFile};

pub(super) fn review(file: &ParsedFile, before: &str) -> Option<String> {
    if file.language != LanguageId::Python || file.source == before {
        return None;
    }
    let (start, branch, tail) = scan(file)?;
    if before.contains("while") {
        let prior = parse_file(&file.path, before).ok()?;
        if prior.has_syntax_errors() || scan(&prior).is_some() {
            return None;
        }
    }
    Some(format!(
        "Possible double advance. After the scan at line {start}, lines {branch} and {tail} both increment the same index. Trace a delimiter immediately followed by an ordinary item. Check that the next item is visited exactly as required. Keep intentional skips."
    ))
}

fn compact(source: &str) -> String {
    source.split_ascii_whitespace().collect()
}

fn scan(file: &ParsedFile) -> Option<(usize, usize, usize)> {
    let src = file.source.as_str();
    if !src.contains("+=") || !src.contains("!=") || !src.contains("while") {
        return None;
    }
    let mut work = vec![file.tree.root_node()];
    let mut budget = 8192usize;
    while let Some(inner) = work.pop() {
        budget = budget.checked_sub(1)?;
        let mut cursor = inner.walk();
        work.extend(inner.named_children(&mut cursor));
        if inner.kind() != "while_statement" {
            continue;
        }
        // Only a direct branch inside the outer loop. Inspect its own path
        // to the shared increment, excluding other arms of the conditional.
        let found = (|| {
            let suite = inner.parent()?;
            let mut branch = suite.parent()?;
            if matches!(branch.kind(), "elif_clause" | "else_clause") {
                branch = branch.parent()?;
            }
            let body = branch.parent()?;
            let outer = body.parent()?;
            if suite.kind() != "block"
                || branch.kind() != "if_statement"
                || outer.kind() != "while_statement"
                || outer.child_by_field_name("body")? != body
                || inner.child_by_field_name("alternative").is_some()
            {
                return None;
            }
            // Match a[i] != stop with identical i < len(a) bounds.
            let test = inner.child_by_field_name("condition")?;
            if test.kind() != "boolean_operator" || test.child(1)?.kind() != "and" {
                return None;
            }
            let compare = test.child_by_field_name("right")?;
            if compare.kind() != "comparison_operator"
                || compare.named_child_count() != 2
                || compare.child(1)?.kind() != "!="
            {
                return None;
            }
            let item = compare.named_child(0)?;
            let seq = item.child_by_field_name("value")?;
            let index = item.child_by_field_name("subscript")?;
            if item.kind() != "subscript"
                || item.named_child_count() != 2
                || seq.kind() != "identifier"
                || index.kind() != "identifier"
            {
                return None;
            }
            let i = src.get(index.byte_range())?;
            let a = src.get(seq.byte_range())?;
            let bound = format!("{i}<len({a})");
            for condition in [
                test.child_by_field_name("left")?,
                outer.child_by_field_name("condition")?,
            ] {
                if compact(src.get(condition.byte_range())?) != bound {
                    return None;
                }
            }
            let mut c = body.walk();
            let mut tail = body
                .named_children(&mut c)
                .filter(|n| n.kind() != "comment");
            tail.find(|n| *n == branch)?;
            let last = tail.next()?;
            if tail.next().is_some() {
                return None;
            }
            let mut c = suite.walk();
            let mut rest = suite
                .named_children(&mut c)
                .filter(|n| n.kind() != "comment");
            rest.find(|n| *n == inner)?;
            let mut step = rest.next()?;
            // A guard for exhaustion may separate the scan from its step.
            if step.kind() == "if_statement" {
                let check = compact(src.get(step.child_by_field_name("condition")?.byte_range())?);
                let exit = step.child_by_field_name("consequence")?;
                if ![format!("{i}>=len({a})"), format!("{i}==len({a})")].contains(&check)
                    || step.child_by_field_name("alternative").is_some()
                    || exit.named_child_count() != 1
                    || !matches!(
                        exit.named_child(0)?.kind(),
                        "return_statement"
                            | "raise_statement"
                            | "break_statement"
                            | "continue_statement"
                    )
                {
                    return None;
                }
                step = rest.next()?;
            }
            let scan_body = inner.child_by_field_name("body")?;
            let mut c = scan_body.walk();
            let advance = scan_body
                .named_children(&mut c)
                .filter(|n| n.kind() != "comment")
                .last()?;
            let unit = format!("{i}+=1");
            for op in [advance, step, last] {
                if op.kind() != "expression_statement" || compact(src.get(op.byte_range())?) != unit
                {
                    return None;
                }
            }
            // Any intervening access could consume the next item or reset
            // the index. Ignore early exits, nested scopes and ambiguous flow.
            let mut pending: Vec<_> = rest.map(|n| (n, true)).collect();
            if pending
                .iter()
                .any(|(stmt, _)| stmt.kind() == "raise_statement")
            {
                return None;
            }
            pending.push((scan_body, false));
            while let Some((node, after)) = pending.pop() {
                budget = budget.checked_sub(1)?;
                match node.kind() {
                    "identifier" if after && [i, a].contains(&src.get(node.byte_range())?) => {
                        return None
                    }
                    "continue_statement"
                    | "break_statement"
                    | "return_statement"
                    | "function_definition"
                    | "class_definition"
                    | "yield" => return None,
                    _ => {}
                }
                let mut c = node.walk();
                pending.extend(node.named_children(&mut c).map(|n| (n, after)));
            }
            Some((
                inner.start_position().row + 1,
                step.start_position().row + 1,
                last.start_position().row + 1,
            ))
        })();
        if found.is_some() {
            return found;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{output_review::Review, syntax_review::check};

    const SCAN: &str = r"def parse(payload):
    cursor = 0
    while cursor < len(payload):
        if payload[cursor] == '{':
            cursor += 1
            while cursor < len(payload) and payload[cursor] != '}':
                record(payload[cursor])
                cursor += 1
            if cursor >= len(payload):
                raise ValueError()
            cursor += 1
            for k in fields:
                register(k)
        elif payload[cursor] == '\n':
            break
        else:
            emit()
        cursor += 1
";

    #[test]
    fn follows_the_scan_path_to_a_second_increment_without_including_source() {
        let Some(Review::Advisory(note)) = check("parse.py", "def parse(payload): pass\n", SCAN)
        else {
            panic!("no review");
        };
        assert!(
            note.contains("line 6") && note.contains("lines 11 and 18"),
            "{note}"
        );
        assert!(note.contains("double advance"));
        assert!(!note.contains("cursor") && !note.contains("payload"));
        let other = SCAN
            .replace("cursor", "p")
            .replace("payload", "items")
            .replace("p += 1", "p+=1 # advance")
            .replace("p < len(items)", "p<len(items)");
        assert!(check("lexer.py", "", &other).is_some());
    }

    #[test]
    fn ignores_consumption_exit_and_unrelated_or_existing_code() {
        let file = parse_file(std::path::Path::new("a.py"), SCAN).unwrap();
        assert!(review(&file, &format!("# existing\n{SCAN}")).is_none());
        for other in [
            SCAN.replace("cursor += 1\n            for", "continue\n            for"),
            SCAN.replace("for k in fields:", "continue\n            for k in fields:"),
            SCAN.replace("register(k)", "register(payload[cursor])"),
            SCAN.replace("register(k)", "cursor = start"),
            SCAN.replace("for k in fields:", "return\n            for k in fields:"),
            SCAN.replace("payload[cursor] !=", "other[cursor] !="),
            SCAN.replace("payload[cursor] !=", "payload[cursor + 1] !="),
            SCAN.replace("record(payload[cursor])", "break"),
            SCAN.replace(
                "for k in fields:",
                "raise RuntimeError()\n            for k in fields:",
            ),
            SCAN.replace("cursor += 1\n", "cursor += 2\n"),
            SCAN.replace("and payload[cursor]", "or payload[cursor]"),
            SCAN.replace(
                "emit()\n        cursor += 1",
                "emit()\n        counter += 1",
            ),
            format!("s = '''{SCAN}'''\n"),
        ] {
            let file = parse_file(std::path::Path::new("code.py"), &other).unwrap();
            assert!(!file.has_syntax_errors());
            assert_eq!(review(&file, ""), None, "{other}");
        }
    }
}
