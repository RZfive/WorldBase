//! Review new Python branches where an operation can appear to succeed
//! without producing the requested result. Hints do not execute code,
//! contain identifiers or data, or automatically reject an edit.
use worldbase_coding::smart_editor::{LanguageId, ParsedFile};

pub(super) fn review(file: &ParsedFile, before: &str) -> Option<String> {
    if file.language != LanguageId::Python || file.source == before {
        return None;
    }
    empty_guard(file, before).or_else(|| silent_write(file, before))
}

// A direct assignment followed by a guard on that exact name. Don't
// generalize to arbitrary collections or to explicitly sized permutations.
fn empty_guard(file: &ParsedFile, before: &str) -> Option<String> {
    let src = file.source.as_str();
    if !src.contains("not ") {
        return None;
    }
    let root = file.tree.root_node();
    let mut imports = root.walk();
    let mut qualified = false;
    let mut direct = false;
    for node in root.named_children(&mut imports).take(128) {
        match node.kind() {
            "import_statement" => qualified |= src.get(node.byte_range())? == "import itertools",
            "import_from_statement" => {
                direct |= src.get(node.byte_range())? == "from itertools import permutations"
            }
            _ => {}
        }
    }
    let mut budget = 8192usize;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        budget = budget.checked_sub(1)?;
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
        if node.kind() != "if_statement" {
            continue;
        }
        let condition = node.child_by_field_name("condition")?;
        if condition.kind() != "not_operator" {
            continue;
        }
        let name = condition.named_child(0)?;
        if name.kind() != "identifier" {
            continue;
        }
        let Some(previous) = node.prev_named_sibling() else {
            continue;
        };
        let Some(assignment) = previous.named_child(0) else {
            continue;
        };
        if previous.kind() != "expression_statement" || assignment.kind() != "assignment" {
            continue;
        }
        let left = assignment.child_by_field_name("left")?;
        if left.kind() != "identifier"
            || src.get(name.byte_range())? != src.get(left.byte_range())?
        {
            continue;
        }
        let rhs = assignment.child_by_field_name("right")?;
        let message = match rhs.kind() {
            "generator_expression" => "A generator object is truthy even when it yields no values. Verify the empty case without accidentally consuming the first item.",
            "call" => {
                let func = rhs.child_by_field_name("function")?;
                let target = src.get(func.byte_range())?;
                match target {
                    "map" | "filter" | "zip" | "enumerate" => "These built-in iterators are truthy even when empty. Check the empty case without accidentally consuming the first item. Ignore if the name is rebound.",
                    "list" | "tuple" if direct || qualified => {
                        let args = rhs.child_by_field_name("arguments")?;
                        if args.named_child_count() != 1 { continue; }
                        let inner = args.named_child(0)?;
                        if inner.kind() != "call" { continue; }
                        let callee = src.get(inner.child_by_field_name("function")?.byte_range())?;
                        if !(direct && callee == "permutations" || qualified && callee == "itertools.permutations") {
                            continue;
                        }
                        let items = inner.child_by_field_name("arguments")?;
                        if items.named_child_count() != 1 || items.named_child(0)?.kind() != "identifier" {
                            continue;
                        }
                        "Full-length permutations yield one empty tuple on empty input. Testing the materialized result for emptiness misses this case. Check the original input if an empty result is required."
                    }
                    _ => continue,
                }
            }
            _ => continue,
        };
        let span = src.get(assignment.start_byte()..condition.end_byte())?;
        if !before.contains(span) {
            return Some(format!(
                "Empty input check at lines {} and {}. {message}",
                assignment.start_position().row + 1,
                condition.start_position().row + 1
            ));
        }
    }
    None
}

// Only flag an unreported pass/continue directly covering a write. Skip
// nested handlers, definitions, logged failures, and explicit recovery.
fn silent_write(file: &ParsedFile, before: &str) -> Option<String> {
    let src = file.source.as_str();
    if !src.contains("except") || !src.contains(".write") {
        return None;
    }
    let mut stack = vec![file.tree.root_node()];
    let mut budget = 8192usize;
    while let Some(node) = stack.pop() {
        budget = budget.checked_sub(1)?;
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
        if node.kind() != "except_clause" {
            continue;
        }
        let mut cursor = node.walk();
        let Some(block) = node
            .named_children(&mut cursor)
            .find(|n| n.kind() == "block")
        else {
            continue;
        };
        if block.named_child_count() != 1
            || !matches!(
                block.named_child(0)?.kind(),
                "continue_statement" | "pass_statement"
            )
        {
            continue;
        }
        let prefix = src.get(node.start_byte()..block.start_byte())?.trim_end();
        if !matches!(
            prefix,
            "except:" | "except Exception:" | "except OSError:" | "except IOError:"
        ) {
            continue;
        }
        let parent = node.parent()?;
        let source = parent.child_by_field_name("body")?;
        if parent.kind() != "try_statement" || before.contains(src.get(parent.byte_range())?) {
            continue;
        }
        let mut nested = vec![source];
        while let Some(part) = nested.pop() {
            budget = budget.checked_sub(1)?;
            if matches!(
                part.kind(),
                "try_statement" | "function_definition" | "class_definition" | "lambda"
            ) {
                continue;
            }
            let mut walk = part.walk();
            nested.extend(part.named_children(&mut walk));
            if part.kind() != "call" {
                continue;
            }
            let callee = part.child_by_field_name("function")?;
            if callee.kind() != "attribute" {
                continue;
            }
            let name = src.get(callee.child_by_field_name("attribute")?.byte_range())?;
            if matches!(
                name,
                "write" | "writelines" | "writerow" | "writerows" | "write_text" | "write_bytes"
            ) {
                return Some(format!("A write at line {} is inside a try block with a silent handler at line {}. Check a failed write. Unless best-effort behavior is intended, propagate or report the error and avoid claiming the output was saved.", part.start_position().row+1, node.start_position().row+1));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::{check, Review};

    fn advice(src: &str) -> Option<String> {
        if let Some(Review::Advisory(note)) = check("compute.py", "", src) {
            Some(note)
        } else {
            None
        }
    }

    #[test]
    fn a_new_truth_check_on_a_lazy_result_is_different_from_a_collection() {
        for rhs in [
            "(i for i in entries)",
            "map(str, data)",
            "filter(bool, data)",
            "zip(a, b)",
            "enumerate(items)",
        ] {
            let program = format!("private_rows = {rhs}\nif not private_rows:\n    print(0)\n");
            let prompt = advice(&program).unwrap();
            assert!(prompt.contains("truthy") && !prompt.contains("private"));
            assert!(check("compute.py", &program, &format!("{program}# other\n")).is_none());
        }
        for rhs in [
            "[]",
            "list(map(str, xs))",
            "sorted(items)",
            "api.map(data)",
            "client.fetch()",
        ] {
            assert!(advice(&format!("rows = {rhs}\nif not rows:\n    print(0)")).is_none());
        }
    }

    #[test]
    fn only_check_full_length_permutations_with_matching_import_binding_and_guard() {
        let source = "import itertools\nrows = list(itertools.permutations(keys))\nif not rows:\n    print(0)\n";
        let direct = source
            .replace("import itertools", "from itertools import permutations")
            .replace("itertools.", "");
        for valid in [source.to_owned(), direct, source.replace("list(", "tuple(")] {
            let note = advice(&valid).unwrap();
            assert!(note.contains("one empty tuple") && note.contains("lines 2 and 3"));
            assert!(!note.contains("keys") && !note.contains("rows"));
        }
        for other in [
            source.replace("keys)", "keys, 2)"),
            source.replace("keys)", "*keys)"),
            source.replace("import itertools", ""),
            source.replace("not rows", "not keys"),
            source.replace("if not rows", "rows.clear()\nif not rows"),
            source.replace("itertools.permutations", "obj.permutations"),
        ] {
            assert!(advice(&other).is_none(), "{other}");
        }
    }

    #[test]
    fn new_unreported_write_failures_are_reviewed_without_copying_private_contents() {
        let source = "for target in targets:\n    try:\n        target.write_text('hidden')\n    except OSError:\n        continue\n";
        let note = advice(source).unwrap();
        assert!(note.contains("line 3") && note.contains("line 4") && !note.contains("hidden"));
        assert!(advice(&source.replace("continue", "pass")).is_some());
        for sample in [
            source.replace("continue", "raise"),
            source.replace("continue", "failures.append(target)"),
            source.replace("target.write_text('hidden')", "target.read_bytes()"),
            source.replace(
                "target.write_text('hidden')",
                "def f(): target.write_text('hidden')",
            ),
            source.replace("except OSError", "except KeyError"),
        ] {
            assert!(advice(&sample).is_none(), "{sample}");
        }
        assert!(check("compute.py", source, &format!("# note\n{source}")).is_none());
    }
}
