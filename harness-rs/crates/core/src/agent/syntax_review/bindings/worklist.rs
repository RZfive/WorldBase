//! A mutable dictionary can drive an iterative resolver as well as a
//! recursive one. Check explicit local worklists only. The correct lifetime
//! of a reference is a contract question, not a property of this syntax.
use std::collections::{BTreeMap, BTreeSet};
use worldbase_coding::smart_editor::{parse_file, ParsedFile};

pub(super) fn review(file: &ParsedFile, before: &str) -> Option<String> {
    let (write, expand) = evidence(file)?;
    if before.contains(".pop") {
        let old = parse_file(&file.path, before).ok()?;
        if old.has_syntax_errors() || evidence(&old).is_some() {
            return None;
        }
    }
    Some(format!(
        "Worklist check at lines {write} and {expand}. A mutable mapping can change while its entries feed the same queue. Trace an earlier reference after its target is replaced, and a replacement referring to its own key. Should references capture the earlier value or use the latest at expansion? Check for unintended cycles. Keep intentional live lookup."
    ))
}

fn evidence(file: &ParsedFile) -> Option<(usize, usize)> {
    let text = file.source.as_str();
    if !text.contains(".pop")
        || !text.contains("while")
        || !(text.contains(".extend") || text.contains(".append"))
    {
        return None;
    }
    let root = file.tree.root_node();
    if root.descendant_count() > 16_384 {
        return None;
    }
    let mut top = root.walk();
    for function in root
        .named_children(&mut top)
        .filter(|n| n.kind() == "function_definition")
    {
        let body = function.child_by_field_name("body")?;
        let mut dictionaries = BTreeSet::new();
        let mut cursor = body.walk();
        for stmt in body.named_children(&mut cursor) {
            if stmt.kind() == "expression_statement" {
                let assignment = stmt.named_child(0)?;
                if assignment.kind() == "assignment" {
                    let left = assignment.child_by_field_name("left")?;
                    if left.kind() == "identifier" {
                        let name = text.get(left.byte_range())?;
                        if assignment.child_by_field_name("right")?.kind() == "dictionary" {
                            dictionaries.insert(name);
                        } else {
                            dictionaries.remove(name);
                        }
                    }
                }
                continue;
            }
            if stmt.kind() != "while_statement" || dictionaries.is_empty() {
                continue;
            }
            let condition = stmt.child_by_field_name("condition")?;
            if condition.kind() != "identifier" {
                continue;
            }
            let queue = text.get(condition.byte_range())?;
            let mut pop = false;
            let mut shadowed = BTreeSet::new();
            let mut updates = BTreeMap::new();
            let mut reads = BTreeMap::new();
            // Propagate the refill call's line only into its arguments.
            let mut stack = vec![(stmt.child_by_field_name("body")?, None)];
            while let Some((node, refill)) = stack.pop() {
                match node.kind() {
                    "function_definition" | "class_definition" | "lambda" | "while_statement" => {
                        continue
                    }
                    "assignment" | "augmented_assignment" | "for_statement" | "for_in_clause" => {
                        let lhs = node.child_by_field_name("left")?;
                        if lhs.kind() == "identifier" {
                            shadowed.insert(text.get(lhs.byte_range())?);
                        } else if lhs.kind() == "subscript" && node.kind() == "assignment" {
                            let receiver = lhs.child_by_field_name("value")?;
                            let key = lhs.child_by_field_name("subscript")?;
                            if receiver.kind() == "identifier"
                                && !matches!(key.kind(), "integer" | "string")
                            {
                                let name = text.get(receiver.byte_range())?;
                                if dictionaries.contains(name) {
                                    updates.insert(name, node.start_position().row + 1);
                                }
                            }
                        }
                    }
                    "call" => {
                        let callee = node.child_by_field_name("function")?;
                        if callee.kind() == "attribute"
                            && text.get(callee.child_by_field_name("object")?.byte_range())?
                                == queue
                        {
                            let operation =
                                text.get(callee.child_by_field_name("attribute")?.byte_range())?;
                            let args = node.child_by_field_name("arguments")?;
                            match operation {
                                "pop" | "popleft" => pop = true,
                                "append" | "appendleft" | "extend" | "extendleft"
                                    if args.kind() == "generator_expression"
                                        || args.named_child_count() == 1 =>
                                {
                                    stack.push((args, Some(node.start_position().row + 1)));
                                    continue;
                                }
                                _ => {}
                            }
                        }
                    }
                    "subscript" => {
                        if let Some(line) = refill {
                            let receiver = node.child_by_field_name("value")?;
                            let key = node.child_by_field_name("subscript")?;
                            if receiver.kind() == "identifier" && key.kind() == "identifier" {
                                reads.insert(text.get(receiver.byte_range())?, line);
                            }
                        }
                    }
                    _ => {}
                }
                let mut children = node.walk();
                stack.extend(node.named_children(&mut children).map(|n| (n, refill)));
            }
            if !pop || shadowed.contains(queue) {
                continue;
            }
            for (name, write) in updates {
                if !shadowed.contains(name) {
                    if let Some(&line) = reads.get(name) {
                        return Some((write, line));
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    const SCRIPT: &str = "def resolve(pending):\n    routes = {}\n    while pending:\n        event = pending.pop()\n        if event.changes:\n            routes[event.key] = event.links\n            continue\n        tag = event.name\n        pending.extend(routes[tag])\n";

    fn inspect(s: &str, before: &str) -> Option<String> {
        let file = parse_file(Path::new("resolver.py"), s).unwrap();
        assert!(!file.has_syntax_errors());
        review(&file, before)
    }

    #[test]
    fn a_mutated_mapping_feeds_the_same_worklist() {
        for src in [
            SCRIPT.to_string(),
            SCRIPT.replace(
                "pending.extend(routes[tag])",
                "pending.extend((item, False) for item in reversed(routes[tag]))",
            ),
            SCRIPT
                .replace("pop()", "popleft()")
                .replace("extend(", "appendleft("),
        ] {
            let note = inspect(&src, "").unwrap_or_else(|| panic!("missing advice for {src}"));
            assert!(
                note.contains("lines 6 and 9")
                    && !note.contains("routes")
                    && !note.contains("pending")
            );
            assert!(inspect(&format!("# moved\n{src}"), &src).is_none());
        }
    }

    #[test]
    fn static_tables_other_queues_and_shadowed_bindings_are_not_evidence() {
        for src in [
            SCRIPT.replace("routes = {}", "routes = existing"),
            SCRIPT.replace("routes[event.key]", "configuration[event.key]"),
            SCRIPT.replace("pending.pop", "other.pop"),
            SCRIPT.replace("pending.extend", "other.extend"),
            SCRIPT.replace("routes[tag]", "other[tag]"),
            SCRIPT.replace("routes[tag]", "snapshot"),
            SCRIPT.replace("pending.extend", "routes = {}\n        pending.extend"),
            SCRIPT.replace("pending.extend", "pending = []\n        pending.extend"),
            SCRIPT.replace(
                "pending.extend(routes[tag])",
                "def fill(): pending.extend(routes[tag])",
            ),
            SCRIPT.replace("routes[event.key]", "routes['fixed']"),
        ] {
            assert!(inspect(&src, "").is_none(), "{src}");
        }
    }
}
