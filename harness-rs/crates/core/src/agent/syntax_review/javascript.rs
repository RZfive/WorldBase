//! Check exported class templates without running foreign code. Changes
//! in calling convention are evidence to review, not automatic failures.
use std::collections::BTreeMap;
use worldbase_coding::smart_editor::ParsedFile;

struct Method {
    line: usize,
    throws_only: bool,
    asynchronous: bool,
    is_static: bool,
    simple_params: Option<usize>,
}

type Class<'a> = BTreeMap<&'a str, Method>;

fn classes(file: &ParsedFile) -> Option<BTreeMap<&str, Class<'_>>> {
    if file.has_syntax_errors() {
        return None;
    }
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    let mut classes = BTreeMap::new();
    let mut remaining = 64usize;
    for export in root
        .named_children(&mut cursor)
        .filter(|n| n.kind() == "export_statement")
    {
        let Some(class) = export.child_by_field_name("declaration") else {
            continue;
        };
        if class.kind() != "class_declaration" {
            continue;
        }
        let mut c = class.walk();
        if class
            .named_children(&mut c)
            .any(|n| matches!(n.kind(), "class_heritage" | "decorator"))
        {
            return None;
        }
        let name = file
            .source
            .get(class.child_by_field_name("name")?.byte_range())?;
        let body = class.child_by_field_name("body")?;
        let mut methods = Class::new();
        let mut b = body.walk();
        for definition in body.named_children(&mut b) {
            if definition.kind() == "comment" {
                continue;
            }
            if definition.kind() != "method_definition" {
                return None;
            }
            remaining = remaining.checked_sub(1)?;
            let Some(key) = definition.child_by_field_name("name") else {
                continue;
            };
            if key.kind() == "private_property_identifier" {
                continue;
            }
            if key.kind() != "property_identifier" {
                return None;
            }
            let id = file.source.get(key.byte_range())?;
            let mut cursor = definition.walk();
            let mut is_static = false;
            let mut asynchronous = false;
            for token in definition
                .children(&mut cursor)
                .take_while(|n| n.start_byte() < key.start_byte())
            {
                match token.kind() {
                    "static" => is_static = true,
                    "async" => asynchronous = true,
                    "comment" => {}
                    _ => return None,
                }
            }
            let parameters = definition.child_by_field_name("parameters")?;
            let mut cursor = parameters.walk();
            let simple_params = parameters
                .named_children(&mut cursor)
                .all(|n| n.kind() == "identifier")
                .then(|| parameters.named_child_count());
            let block = definition.child_by_field_name("body")?;
            let mut cursor = block.walk();
            let mut statements = block
                .named_children(&mut cursor)
                .filter(|n| n.kind() != "comment");
            let throws_only = statements
                .next()
                .is_some_and(|n| n.kind() == "throw_statement")
                && statements.next().is_none();
            let method = Method {
                line: definition.start_position().row + 1,
                throws_only,
                asynchronous,
                is_static,
                simple_params,
            };
            if methods.insert(id, method).is_some() {
                return None;
            }
        }
        if classes.insert(name, methods).is_some() || classes.len() > 8 {
            return None;
        }
    }
    Some(classes)
}

pub(super) fn implementation_hint(file: &ParsedFile) -> Option<String> {
    let classes = classes(file)?;
    let count = classes
        .values()
        .map(|methods| methods.values().filter(|m| m.throws_only).count())
        .max()?;
    (count >= 2).then(|| format!(
        "An exported class has {count} methods whose bodies only throw. Check intended placeholders and preserve the public calling convention. Trace a nonempty initial state through two updates and a read on the same instance. Check independent instances and unrelated entries. Respect required exceptions."
    ))
}

pub(super) fn review(old: &ParsedFile, current: &ParsedFile) -> Option<String> {
    if !old.source.contains("throw") || !old.source.contains("class") {
        return None;
    }
    let prior = classes(old)?;
    let now = classes(current)?;
    for (name, methods) in prior {
        let Some(updated) = now.get(name) else {
            continue;
        };
        let stubs = methods.values().filter(|m| m.throws_only).count();
        if stubs < 2 {
            continue;
        }
        for (id, earlier) in methods {
            if !earlier.throws_only || id == "constructor" {
                continue;
            }
            let change = match updated.get(id) {
                None => "is no longer a direct method",
                Some(m) if m.throws_only => "still has only a throw statement",
                Some(m) if m.is_static != earlier.is_static => {
                    "changed between static and instance"
                }
                Some(m) if m.asynchronous != earlier.asynchronous => {
                    "changed between sync and async"
                }
                Some(m) if matches!((m.simple_params, earlier.simple_params), (Some(a), Some(b)) if a < b) => {
                    "declares fewer positional parameters"
                }
                _ => continue,
            };
            return Some(format!(
                "The exported class method at original line {} {change}. Verify the public interface and the calling sequence. Keep intentional changes and required exceptions.",
                earlier.line
            ));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::{check, implementation_hint, Review};

    const TEMPLATE: &str = r#"export class HiddenExample {
  constructor() { throw Error(); }
  apply(id, change) { /* placeholder */ throw Error(); }
  snapshot() { throw Error(); }
}"#;
    const CODE: &str = r#"export class HiddenExample {
  constructor(data = {}) { this.data = data; }
  apply(id, change) { this.data[id] = change; }
  snapshot() { return this.data; }
}"#;

    #[test]
    fn check_template_preserves_interface_and_omits_names() {
        let hint = implementation_hint("flow.mjs", TEMPLATE).unwrap();
        assert!(hint.contains("3 methods") && hint.contains("nonempty"));
        assert!(!hint.contains("HiddenExample"));
        assert!(implementation_hint("flow.mjs", CODE).is_none());
        assert!(check("flow.js", TEMPLATE, CODE).is_none());
        for (from, to, why) in [
            ("apply(", "async apply(", "sync and async"),
            ("apply(", "static apply(", "static and instance"),
            ("apply(id, change)", "apply(id)", "fewer positional"),
            ("apply(", "update(", "no longer a direct"),
            ("this.data[id] = change", "throw Error()", "only a throw"),
        ] {
            let Some(Review::Advisory(note)) = check("flow.js", TEMPLATE, &CODE.replace(from, to))
            else {
                panic!("{why}")
            };
            assert!(note.contains(why) && note.contains("line 3"));
            assert!(!note.contains("HiddenExample") && !note.contains("apply"));
        }
    }

    #[test]
    fn no_assumptions_about_inherited_computed_or_flexible_methods() {
        for changed in [
            CODE.replace("apply(id, change)", "apply(...args)"),
            CODE.replace("apply(id, change)", "apply(id, change = 1)"),
            CODE.replace("apply", "['apply']"),
            CODE.replace("apply", "apply = function")
                .replace("; }\n  snapshot", "; };\n  snapshot"),
            CODE.replace("HiddenExample", "HiddenExample extends Parent")
                .replace("apply", "update"),
        ] {
            assert!(
                check("sample.js", TEMPLATE, &changed).is_none(),
                "{changed}"
            );
        }
        let one = "export class X { call() { throw Error(); } }";
        assert!(implementation_hint("module.js", one).is_none());
        assert!(implementation_hint("module.js", "export class Bad {throw").is_none());
        assert!(check("sample.js", one, "export class X {}").is_none());
    }
}
