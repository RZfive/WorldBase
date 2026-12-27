//! Look for a specific source of stale references. A caller builds a local
//! dictionary, mutates it and passes it to a recursive resolver. A lookup
//! uses the current binding, which may be deliberate. Offer a trace, never
//! a completion gate. Do not include names, literals or source in the hint.
mod worklist;
use std::collections::{BTreeMap, BTreeSet};
use worldbase_coding::smart_editor::{parse_file, LanguageId, ParsedFile};

pub(super) fn review(file: &ParsedFile, before: &str) -> Option<String> {
    if file.language != LanguageId::Python || file.source == before {
        return None;
    }
    let Some((write, recurse)) = shared_lookup(file) else {
        return worklist::review(file, before);
    };
    if before.contains('[') {
        let old = parse_file(&file.path, before).ok()?;
        if old.has_syntax_errors() || shared_lookup(&old).is_some() {
            return None;
        }
    }
    Some(format!(
        "A dictionary appears to be updated at line {write} and used for recursive lookup at line {recurse}. Trace a key that refers to a second key, then replace the second key. Check whether the first should retain its previous meaning or see the update. Try a replacement that refers to its own key and check for an unintended cycle. Follow the requested semantics."
    ))
}

// Only direct calls and at most one closure boundary. Qualify each variable
// with its defining function so equal parameter names cannot imply aliasing.
type Slot<'a> = (&'a str, &'a str);

#[derive(Default)]
struct Flow<'a> {
    assignments: BTreeMap<Slot<'a>, Option<usize>>,
    shadowed: BTreeSet<Slot<'a>>,
    writes: BTreeMap<Slot<'a>, usize>,
    readers: BTreeMap<Slot<'a>, usize>,
    calls: Vec<(Slot<'a>, Slot<'a>, usize)>,
    outer: BTreeMap<&'a str, &'a str>,
    invoked: BTreeMap<Slot<'a>, usize>,
    captures: Vec<(Slot<'a>, usize)>,
}

impl Flow<'_> {
    fn dictionary(&self, slot: Slot<'_>, line: usize) -> bool {
        matches!(self.assignments.get(&slot), Some(Some(start)) if *start < line)
    }

    fn local(&self, slot: Slot<'_>) -> bool {
        self.shadowed.contains(&slot) || self.assignments.contains_key(&slot)
    }

    fn evidence(&self) -> Option<(usize, usize)> {
        let mut lookups = BTreeSet::new();
        let mut stores = BTreeMap::new();
        for (&slot, &line) in &self.writes {
            if self.dictionary(slot, line) {
                stores.insert(slot, line);
            }
        }
        // Project one call edge back to a local dictionary in the caller.
        for &(source, target, line) in &self.calls {
            if !self.dictionary(source, line)
                || self.assignments.contains_key(&target)
                || self.local((source.0, target.0))
                || self.local((target.0, target.0))
            {
                continue;
            }
            if let Some(&site) = self.writes.get(&target) {
                stores.insert(source, site);
            }
            if let Some(&site) = self.readers.get(&target) {
                lookups.insert((source, site));
            }
        }
        // A recursive closure may instead look up a dictionary directly in
        // its parent. Check that it is invoked there and neither name is rebound.
        for &((inner, key), site) in &self.captures {
            let Some(&parent) = self.outer.get(inner) else {
                continue;
            };
            let Some(&line) = self.invoked.get(&(parent, inner)) else {
                continue;
            };
            let source = (parent, key);
            if self.dictionary(source, line)
                && !self.local((inner, key))
                && !self.local((inner, inner))
                && !self.assignments.contains_key(&(parent, inner))
            {
                lookups.insert((source, site));
            }
        }
        lookups
            .into_iter()
            .find_map(|(slot, site)| Some((*stores.get(&slot)?, site)))
    }
}

fn shared_lookup(file: &ParsedFile) -> Option<(usize, usize)> {
    let src = file.source.as_str();
    if !src.contains('[') || !src.contains('{') || !src.contains("def ") {
        return None;
    }

    let mut functions = BTreeMap::new();
    let mut flow = Flow::default();
    let mut signatures = BTreeMap::new();
    let root = file.tree.root_node();
    let mut c = root.walk();
    let mut pending: Vec<_> = root
        .named_children(&mut c)
        .filter(|f| f.kind() == "function_definition")
        .map(|f| (None, f))
        .collect();
    while let Some((parent, f)) = pending.pop() {
        let name = src.get(f.child_by_field_name("name")?.byte_range())?;
        if functions.len() >= 64
            || functions
                .insert(name, f.child_by_field_name("body")?)
                .is_some()
        {
            return None;
        }
        if let Some(parent) = parent {
            flow.outer.insert(name, parent);
        } else {
            let body = f.child_by_field_name("body")?;
            let mut cursor = body.walk();
            pending.extend(
                body.named_children(&mut cursor)
                    .filter(|f| f.kind() == "function_definition")
                    .map(|f| (Some(name), f)),
            );
        }
        let params = f.child_by_field_name("parameters")?;
        if params.named_child_count() > 16 {
            continue;
        }
        let mut cursor = params.walk();
        let params = params
            .named_children(&mut cursor)
            .map(|p| {
                let id = match p.kind() {
                    "identifier" => p,
                    "typed_parameter" => p.named_child(0)?,
                    "default_parameter" | "typed_default_parameter" => {
                        p.child_by_field_name("name")?
                    }
                    _ => return None,
                };
                (id.kind() == "identifier").then(|| &src[id.byte_range()])
            })
            .collect::<Option<Vec<_>>>();
        if let Some(params) = params {
            signatures.insert(name, params);
        }
    }
    let mut remaining = 8192usize;
    for (name, body) in functions {
        let Some(parameters) = signatures.get(name) else {
            continue;
        };
        flow.shadowed.extend(parameters.iter().map(|&p| (name, p)));
        let mut stack = vec![body];
        while let Some(node) = stack.pop() {
            remaining = remaining.checked_sub(1)?;
            match node.kind() {
                "function_definition" | "class_definition" => {
                    let local = node.child_by_field_name("name")?;
                    flow.shadowed.insert((name, &src[local.byte_range()]));
                    continue;
                }
                "decorated_definition" | "nonlocal_statement" | "global_statement" => return None,
                "lambda"
                | "list_comprehension"
                | "set_comprehension"
                | "dictionary_comprehension"
                | "generator_expression" => continue,
                _ => {}
            }
            let mut cursor = node.walk();
            stack.extend(node.named_children(&mut cursor));
            let line = node.start_position().row + 1;
            if matches!(
                node.kind(),
                "assignment" | "augmented_assignment" | "for_statement"
            ) {
                let left = node.child_by_field_name("left")?;
                if left.kind() == "identifier" {
                    let slot = (name, &src[left.byte_range()]);
                    let initial = node.kind() == "assignment"
                        && node
                            .child_by_field_name("right")
                            .is_some_and(|n| n.kind() == "dictionary");
                    // Reassignments make the identity uncertain, regardless of order.
                    flow.assignments
                        .entry(slot)
                        .and_modify(|v| *v = None)
                        .or_insert(initial.then_some(line));
                } else if left.kind() == "subscript" && node.kind() == "assignment" {
                    let object = left.child_by_field_name("value")?;
                    if object.kind() == "identifier" {
                        flow.writes.insert((name, &src[object.byte_range()]), line);
                    }
                }
                continue;
            }
            if node.kind() != "call" {
                continue;
            }
            let target = node.child_by_field_name("function")?;
            if target.kind() != "identifier" {
                continue;
            }
            let callee = &src[target.byte_range()];
            let Some(params) = signatures.get(callee) else {
                continue;
            };
            let args = node.child_by_field_name("arguments")?;
            if args.kind() != "argument_list" || args.named_child_count() > params.len() {
                continue;
            }
            let mut cursor = args.walk();
            let values: Vec<_> = args.named_children(&mut cursor).collect();
            if values.iter().any(|n| {
                matches!(
                    n.kind(),
                    "keyword_argument" | "list_splat" | "dictionary_splat" | "comment"
                )
            }) {
                continue;
            }
            if callee != name {
                if flow.outer.get(callee) == Some(&name) {
                    flow.invoked.insert((name, callee), line);
                } else if !flow.outer.contains_key(callee) {
                    for (arg, &param) in values.iter().zip(params) {
                        if arg.kind() == "identifier" {
                            flow.calls.push((
                                (name, &src[arg.byte_range()]),
                                (callee, param),
                                line,
                            ));
                        }
                    }
                }
                continue;
            }
            for value in &values {
                let table = match value.kind() {
                    "subscript" => value.child_by_field_name("value")?,
                    "call" => {
                        let method = value.child_by_field_name("function")?;
                        if method.kind() != "attribute"
                            || &src[method.child_by_field_name("attribute")?.byte_range()] != "get"
                        {
                            continue;
                        }
                        method.child_by_field_name("object")?
                    }
                    _ => continue,
                };
                if table.kind() != "identifier" {
                    continue;
                }
                let variable = &src[table.byte_range()];
                if let Some(index) = params.iter().position(|&p| p == variable) {
                    if values.get(index).is_some_and(|arg| {
                        arg.kind() == "identifier" && &src[arg.byte_range()] == variable
                    }) {
                        flow.readers.insert((name, variable), line);
                    }
                } else if flow.outer.contains_key(name) {
                    flow.captures.push(((name, variable), line));
                }
            }
        }
    }
    flow.evidence()
}

#[cfg(test)]
mod tests {
    use super::super::{check, Review};

    const RECURSIVE: &str = "\
def follow(label, links):
    if label in links:
        return follow(links[label], links)
    return label

def publish(key, value, registry):
    registry[key] = value

def select(changes, start):
    confidential_entries = {}
    for key, target in changes:
        publish(key, target, confidential_entries)
    return follow(start, confidential_entries)
";

    #[test]
    fn shared_recursive_lookup_follows_callers_by_position_without_disclosing_text() {
        let Some(Review::Advisory(note)) = check("service.py", "", RECURSIVE) else {
            panic!("missing shared-table review")
        };
        for detail in ["line 3", "line 7", "previous", "cycle"] {
            assert!(note.contains(detail), "{note}");
        }
        for sensitive in ["confidential", "links", "publish", "registry", "follow"] {
            assert!(!note.contains(sensitive));
        }
        let direct = "\
def expand(x, rules, depth=0):
    if depth > 8 or x not in rules:
        return x
    return expand(rules.get(x), rules, depth + 1)

def render(key, name, dest):
    redirects = {}
    redirects[name] = dest
    return expand(key, redirects)
";
        let Some(Review::Advisory(note)) = check("service.py", "", direct) else {
            panic!("missing direct update review")
        };
        assert!(note.contains("line 4") && note.contains("line 8"));
    }

    #[test]
    fn shared_recursive_lookup_rejects_unrelated_or_ambiguous_flows() {
        for src in [
            RECURSIVE.replace("target, confidential_entries", "target, other"),
            RECURSIVE.replace("links[label], links", "links[label], copy"),
            RECURSIVE.replace("links[label]", "next_key"),
            RECURSIVE.replace("links[label]", "unrelated[label]"),
            RECURSIVE.replace("return follow(start", "confidential_entries = {}\n    return follow(start"),
            RECURSIVE.replace("def follow", "@wrap\ndef follow"),
            RECURSIVE.replace("select(changes, start)", "select(changes, start, follow)"),
            RECURSIVE.replace("confidential_entries = {}", "follow = external\n    confidential_entries = {}"),
            RECURSIVE.replace("follow(label, links)", "follow(label, links, follow=None)"),
            RECURSIVE.replace("confidential_entries = {}", "def follow(x, y): return 1\n    confidential_entries = {}"),
            RECURSIVE.replace("start, confidential_entries", "start, links=confidential_entries"),
            RECURSIVE.replace("def publish", "def publish(a,b,c):\n    return 1\n\ndef publish"),
            RECURSIVE.replace("registry[key] = value", "registry.get(key)"),
            RECURSIVE.replace("return follow(links[label], links)", "return 'follow(links[label], links)'"),
            RECURSIVE.replace("return follow(links[label], links)", "def inner():\n            return follow(links[label], links)\n        return inner"),
        ] {
            assert!(check("service.py", "", &src).is_none(), "{src}");
        }
        assert!(check(
            "service.py",
            RECURSIVE,
            &format!("{RECURSIVE}\n# unrelated\n")
        )
        .is_none());
    }

    #[test]
    fn nested_resolver_must_actually_capture_and_use_the_same_dictionary() {
        let source = "\
def bundle(deps, start):
    by_id = {}
    def visit(label):
        if label not in by_id:
            return label
        return visit(by_id[label])
    for key, child in deps:
        by_id[key] = child
    return visit(start)
";
        for text in [
            source.to_owned(),
            source.replace("by_id[label]", "by_id.get(label)"),
        ] {
            let Some(Review::Advisory(note)) = check("pipeline.py", "", &text) else {
                panic!("missed a nested recursive reference")
            };
            assert!(note.contains("line 8") && note.contains("line 6"));
            assert!(!note.contains("by_id") && !note.contains("deps"));
        }
        for text in [
            source.replace("visit(label)", "visit(label, by_id=None)"),
            source.replace("if label", "by_id = {}\n        if label"),
            source.replace("if label", "global by_id\n        if label"),
            source.replace("return visit(start)", "return start"),
            source.replace(
                "return visit(start)",
                "visit = callback\n    return visit(start)",
            ),
            source.replace("by_id[label]", "outer[label]"),
            source.replace("return visit(by_id", "return next_step(by_id"),
            source.replace("return visit(by_id[label])", "return by_id[label]"),
            source.replace("def visit", "@memoize\n    def visit"),
        ] {
            assert!(check("pipeline.py", "", &text).is_none(), "{text}");
        }
    }
}
