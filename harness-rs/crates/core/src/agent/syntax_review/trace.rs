//! Give the model concrete control-flow paths to trace while reviewing a
//! change. Only line numbers leave this module. An apparent cycle or equal
//! expression is not proof of a bug and must never block a correct delivery.
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use worldbase_coding::smart_editor::{LanguageId, ParsedFile};

#[derive(Default)]
struct Uses<'a> {
    writes: Vec<(&'a str, usize)>,
    reads: Vec<(&'a str, usize)>,
}

type Edges<'a> = BTreeMap<&'a str, Vec<(&'a str, usize)>>;

// Only report a closed path of direct calls back to the actual reader.
// Search breadth first and bound both the path and total work per file.
fn cycle<'a>(edges: &Edges<'a>, reader: &'a str, budget: &mut usize) -> Option<Vec<usize>> {
    let mut seen = BTreeSet::from([reader]);
    let mut queue = VecDeque::from([(reader, Vec::new())]);
    while let Some((method, path)) = queue.pop_front() {
        for &(next, line) in edges.get(method).into_iter().flatten() {
            *budget = budget.checked_sub(1)?;
            let mut lines = path.clone();
            lines.push(line);
            if next == reader {
                return Some(lines);
            }
            if lines.len() < 4 && seen.insert(next) {
                queue.push_back((next, lines));
            }
        }
    }
    None
}

pub(super) fn lookup(file: &ParsedFile, recursive_only: bool) -> Option<String> {
    if file.language != LanguageId::Python
        || !file.source.contains("self.")
        || !file.source.contains('[')
    {
        return None;
    }
    let mut plain = None;
    let mut remaining = 8192usize;
    let mut budget = 512usize;
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    for class in root
        .named_children(&mut cursor)
        .filter(|n| n.kind() == "class_definition")
    {
        let mut fields = BTreeMap::<_, Uses>::new();
        let mut edges = Edges::new();
        let mut inner = class.walk();
        for method in class
            .child_by_field_name("body")?
            .named_children(&mut inner)
            .filter(|n| n.kind() == "function_definition")
        {
            let name = file
                .source
                .get(method.child_by_field_name("name")?.byte_range())?;
            let receiver = method.child_by_field_name("parameters")?.named_child(0);
            if receiver.and_then(|node| file.source.get(node.byte_range())) != Some("self") {
                continue;
            }
            if edges.insert(name, vec![]).is_some() {
                return None;
            }
            let mut stack = vec![method.child_by_field_name("body")?];
            while let Some(node) = stack.pop() {
                remaining = remaining.checked_sub(1)?;
                if matches!(
                    node.kind(),
                    "function_definition"
                        | "class_definition"
                        | "lambda"
                        | "list_comprehension"
                        | "dictionary_comprehension"
                        | "set_comprehension"
                        | "generator_expression"
                ) {
                    continue;
                }
                let mut c = node.walk();
                stack.extend(node.named_children(&mut c));
                let line = node.start_position().row + 1;
                let (field, write) = match node.kind() {
                    "subscript" => {
                        let parent = node.parent()?;
                        if parent.kind() == "delete_statement" {
                            continue;
                        }
                        (
                            node.child_by_field_name("value")?,
                            parent.kind() == "assignment"
                                && parent.child_by_field_name("left") == Some(node),
                        )
                    }
                    "call" => {
                        let target = node.child_by_field_name("function")?;
                        if target.kind() != "attribute" {
                            continue;
                        }
                        let owner = target.child_by_field_name("object")?;
                        let callee = file
                            .source
                            .get(target.child_by_field_name("attribute")?.byte_range())?;
                        if file.source.get(owner.byte_range())? == "self" {
                            edges.get_mut(name)?.push((callee, line));
                            continue;
                        }
                        if callee != "get" {
                            continue;
                        }
                        (owner, false)
                    }
                    _ => continue,
                };
                if field.kind() != "attribute"
                    || file
                        .source
                        .get(field.child_by_field_name("object")?.byte_range())?
                        != "self"
                {
                    continue;
                }
                let key = file
                    .source
                    .get(field.child_by_field_name("attribute")?.byte_range())?;
                let uses = fields.entry(key).or_default();
                if write {
                    uses.writes.push((name, line));
                } else {
                    uses.reads.push((name, line));
                }
            }
        }
        for access in fields.values() {
            for &(reader, read) in &access.reads {
                let Some(&(_, write)) = access.writes.iter().find(|(writer, _)| *writer != reader)
                else {
                    continue;
                };
                let locations = format!(
                    "An instance field is updated at line {write} and queried at line {read}."
                );
                if let Some(lines) = cycle(&edges, reader, &mut budget) {
                    let trace = lines
                        .iter()
                        .map(usize::to_string)
                        .collect::<Vec<_>>()
                        .join(" -> ");
                    return Some(format!(
                        "{locations} Possible call cycle through {trace}. Trace a stored item that depends on a second key. Change only that second key and follow every lookup again. Check whether existing references should see the old or new value, including indirect dependencies. Also check termination when keys repeat."
                    ));
                }
                if !recursive_only && plain.is_none() {
                    plain = Some(format!(
                        "{locations} Trace a reuse of the same key. Check when references must capture a prior value versus observe subsequent updates, including indirect users. Follow the requested behavior."
                    ));
                }
            }
        }
    }
    plain
}

// Exact AST text only. Keep branches inside one function, ignore simple
// sentinel returns, and avoid warning about an existing pair of returns.
pub(super) fn repeated_result(file: &ParsedFile, before: &str) -> Option<String> {
    let source = &file.source;
    if !source.contains("return") || !source.contains("if") {
        return None;
    }
    let mut remaining = 8192usize;
    let mut branches = BTreeMap::<usize, usize>::new();
    let mut seen = BTreeMap::new();
    let mut pairs = Vec::new();
    let mut stack = vec![(file.tree.root_node(), None, None)];
    while let Some((node, mut owner, mut arm)) = stack.pop() {
        remaining = remaining.checked_sub(1)?;
        match node.kind() {
            "function_definition"
            | "function_declaration"
            | "method_definition"
            | "method_declaration"
            | "function_item"
            | "arrow_function"
            | "function_expression"
            | "closure_expression"
            | "func_literal"
            | "lambda"
            | "lambda_expression" => {
                owner = Some(node.id());
                arm = None;
            }
            "if_statement" | "if_expression" | "elif_clause" => {
                if let Some(id) = owner {
                    *branches.entry(id).or_default() += 1;
                    arm = Some(node.id());
                }
            }
            "return_statement" | "return_expression" => {
                if let (Some(scope), Some(branch), Some(value)) = (owner, arm, node.named_child(0))
                {
                    if matches!(
                        value.kind(),
                        "tuple"
                            | "list"
                            | "dictionary"
                            | "object"
                            | "array"
                            | "tuple_expression"
                            | "array_expression"
                            | "struct_expression"
                            | "binary_operator"
                            | "binary_expression"
                            | "call"
                            | "call_expression"
                            | "method_invocation"
                            | "parenthesized_expression"
                            | "expression_list"
                            | "object_creation_expression"
                    ) {
                        let expr = source.get(node.byte_range())?;
                        if (14..=180).contains(&expr.len()) && !expr.contains('\n') {
                            let line = node.start_position().row + 1;
                            let (old, at) = *seen.entry((scope, expr)).or_insert((branch, line));
                            if old != branch && at != line && pairs.len() < 64 {
                                pairs.push((scope, expr, at.min(line), at.max(line)));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = node.walk();
        stack.extend(node.named_children(&mut c).map(|child| (child, owner, arm)));
    }
    let (_, _, first, second) = pairs.into_iter().find(|(scope, expr, _, _)| {
        branches.get(scope).is_some_and(|&n| n >= 4) && before.matches(expr).take(2).count() < 2
    })?;
    Some(format!(
        "Different branches return the same expression on lines {first} and {second}. Trace one input reaching each. Vary the immediately preceding step while keeping the last input fixed. Recompute each boundary from the intermediate state. Equal expressions can be intentional."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use worldbase_coding::smart_editor::parse_file;

    fn parsed(path: &str, text: &str) -> ParsedFile {
        let file = parse_file(Path::new(path), text).unwrap();
        assert!(!file.has_syntax_errors(), "{path}");
        file
    }

    const LOOP: &str = "class Mapper:\n    def put(self, a, b):\n        self.private_map[a] = b\n    def get(self, a):\n        b = self.private_map.get(a)\n        return self.first(b)\n    def first(self, e):\n        return self.second(e)\n    def second(self, a):\n        return self.get(a)\n";

    #[test]
    fn trace_back_to_the_actual_reader_or_stick_to_local_evidence() {
        let file = parsed("m.py", LOOP);
        let note = lookup(&file, true).unwrap();
        assert!(note.contains("line 3") && note.contains("line 5"));
        assert!(note.contains("6 -> 8 -> 10"));
        assert!(!note.contains("private_map") && !note.contains("Mapper"));
        let direct = LOOP.replace("self.first(b)", "self.get(b)");
        let note = lookup(&parsed("m.py", &direct), true).unwrap();
        assert!(note.contains("cycle through 6.") && !note.contains("->"));
        for case in [
            LOOP.replace("self.get(a)", "self.first(a)"),
            LOOP.replace("self.first(b)", "alternate.first(b)"),
            LOOP.replace("self.get(a)", "(lambda: self.get(a))()"),
            LOOP.replace("    def second", "class Other:\n    def second"),
            LOOP.replace("self.first(b)", "\"self.get(a)\""),
            LOOP.replace(
                "    def first(self, e):",
                "    @staticmethod\n    def first(self, e):",
            ),
        ] {
            let file = parsed("m.py", &case);
            assert!(lookup(&file, true).is_none());
            assert!(!lookup(&file, false).unwrap().contains("cycle"));
        }
    }

    #[test]
    fn skip_cross_class_shadowed_or_indeterminate_writes() {
        for case in [
            LOOP.replace("    def get", "class Other:\n    def get"),
            LOOP.replace("self.private_map.get", "self.other_map.get"),
            LOOP.replace("put(self,", "put(other,"),
            LOOP.replace("self.private_map[a] = b", "del self.private_map[a]"),
            LOOP.replace(
                "self.private_map[a] = b",
                "def nested(): self.private_map[a] = b",
            ),
            LOOP.to_owned() + "    def get(self, a): return a\n",
        ] {
            assert!(lookup(&parsed("m.py", &case), false).is_none());
        }
    }

    const QUOTE: &str = "def cost(q, item):\n    if not q: return None\n    if q[0]:\n        if q[1]: return (item, q[1])\n        return (item, 1)\n    if q[2]:\n        if q[3]: return (item, q[1])\n    return (item, 0)\n";

    #[test]
    fn only_new_equal_computations_inside_one_branching_function() {
        let file = parsed("quote.py", QUOTE);
        let finding = repeated_result(&file, "").unwrap();
        assert!(finding.contains("lines 4 and 7"));
        assert!(!finding.contains("item"));
        assert!(repeated_result(&file, QUOTE).is_none());
        for case in [
            QUOTE.replace("return (item, q[1])", "return None"),
            QUOTE.replacen("return (item, q[1])", "return (item, q[3])", 1),
            QUOTE.replace("    if q[2]:", "def other(q, item):\n    if q[2]:"),
            QUOTE
                .replace("    if q[2]:", "    def inner():\n        if q[2]:")
                .replace("        if q[3]", "            if q[3]"),
            "def cost(q):\n    if q: return len(q)\n    if not q: return len(q)".to_owned(),
        ] {
            assert!(repeated_result(&parsed("quote.py", &case), "").is_none());
        }
    }

    #[test]
    fn the_same_check_applies_to_several_statically_parsed_languages() {
        let body = "if (x<0) {return rate(x, 0);} if (x==0) {return 0;} if (x>3) {return rate(x, 1);} if (x>2) {return rate(x, 0);} return 2;";
        for (path, prefix, suffix) in [
            ("a.js", "function calc(x){", "}"),
            ("a.ts", "function calc(x: number){", "}"),
            ("a.tsx", "function calc(x: number){", "}"),
            ("a.java", "class C {int calc(int x){", "}}"),
            ("a.go", "package m\nfunc calc(x int) int {", "}\n"),
            ("a.rs", "fn calc(x:i32) -> i32 {", "}"),
        ] {
            let code = format!("{prefix}\n{}\n{suffix}", body.replace("} ", "}\n"));
            let file = parsed(path, &code);
            let report = repeated_result(&file, "");
            assert!(report.is_some(), "{path}");
            assert!(!report.unwrap().contains("rate("));
        }
    }
}
