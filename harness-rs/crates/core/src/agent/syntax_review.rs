//! In-memory checks on a complete file. Never run a program, read from
//! disk or copy source text into a diagnostic. A clean parse is not a test.
mod acceptance;
mod bindings;
mod exceptions;
mod grouping;
mod iteration;
mod javascript;
mod placeholder;
mod python_guards;
mod returns;
mod state;
mod trace;
use super::output_review::Review;
pub(super) use placeholder::single_placeholder;
use std::{collections::BTreeMap, path::Path};
use worldbase_coding::smart_editor::{parse_file, LanguageId, ParsedFile};

const LIMIT: usize = 32_768;

// Keep API comparisons narrow. Only inspect top-level functions and direct
// methods with unique names. Dynamic assignment, decorators and inheritance
// can supply implementations too, so these observations are always advisory.
struct Function {
    line: usize,
    stub: bool,
    arity: usize,
}

fn functions(file: &ParsedFile) -> Option<BTreeMap<(&str, &str), Function>> {
    let mut result = BTreeMap::new();
    let mut scopes = vec![("", file.tree.root_node())];
    while let Some((owner, scope)) = scopes.pop() {
        let mut cursor = scope.walk();
        for node in scope.named_children(&mut cursor) {
            if node.kind() != "function_definition"
                && !(owner.is_empty() && node.kind() == "class_definition")
            {
                continue;
            }
            let name = file
                .source
                .get(node.child_by_field_name("name")?.byte_range())?;
            if name.starts_with('_') && name != "__init__" {
                continue;
            }
            let body = node.child_by_field_name("body")?;
            if node.kind() == "class_definition" {
                scopes.push((name, body));
                continue;
            }
            if result.len() >= 64 {
                return None;
            }
            let mut c = body.walk();
            let mut statements = body
                .named_children(&mut c)
                .filter(|s| s.kind() != "comment")
                .peekable();
            if statements.peek().is_some_and(|s| {
                s.kind() == "expression_statement"
                    && s.named_child(0).is_some_and(|n| n.kind() == "string")
            }) {
                statements.next();
            }
            let stub = match (statements.next(), statements.next()) {
                (Some(stmt), None) => matches!(
                    file.source.get(stmt.byte_range())?,
                    "pass" | "..." | "raise NotImplementedError" | "raise NotImplementedError()"
                ),
                _ => false,
            };
            let info = Function {
                line: node.start_position().row + 1,
                arity: node.child_by_field_name("parameters")?.named_child_count(),
                stub,
            };
            if result.insert((owner, name), info).is_some() {
                return None;
            }
        }
    }
    Some(result)
}

// Compare the public export names, not their implementation form. Decline
// re-exports, destructuring, type-only exports and complex syntax.
fn direct_exports(file: &ParsedFile) -> Option<BTreeMap<&str, usize>> {
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    let mut names = BTreeMap::new();
    for stmt in root
        .named_children(&mut cursor)
        .filter(|n| n.kind() == "export_statement")
    {
        let line = stmt.start_position().row + 1;
        let mut c = stmt.walk();
        if stmt.children(&mut c).any(|n| n.kind() == "default") {
            names.insert("default", line);
            continue;
        }
        let decl = stmt.child_by_field_name("declaration")?;
        let name = match decl.kind() {
            "class_declaration" | "function_declaration" | "generator_function_declaration" => {
                decl.child_by_field_name("name")?
            }
            "lexical_declaration" | "variable_declaration" if decl.named_child_count() == 1 => {
                decl.named_child(0)?.child_by_field_name("name")?
            }
            _ => return None,
        };
        if !matches!(name.kind(), "identifier" | "type_identifier") || names.len() >= 64 {
            return None;
        }
        names.insert(file.source.get(name.byte_range())?, line);
    }
    Some(names)
}

pub(super) fn implementation_hint(path: &str, source: &str) -> Option<String> {
    if source.len() <= LIMIT
        && source.contains("export")
        && source.contains("throw")
        && matches!(
            path.rsplit_once('.')?.1,
            "js" | "jsx" | "mjs" | "ts" | "tsx" | "mts"
        )
    {
        return javascript::implementation_hint(&parse_file(Path::new(path), source).ok()?);
    }
    if !path.ends_with(".py") || source.len() > LIMIT || !source.contains("def ") {
        return None;
    }
    let file = parse_file(Path::new(path), source).ok()?;
    if file.has_syntax_errors() {
        return None;
    }
    let methods = functions(&file)?;
    let stubs = methods.values().filter(|f| f.stub).count();
    if stubs == 0 {
        return trace::lookup(&file, false);
    }
    let note = if methods.keys().any(|(class, _)| !class.is_empty()) {
        "Trace state changes and the boundary between a valid empty result and an invalid operation. Check the return shape and exact conditions for exceptions."
    } else {
        "Trace one ordinary case, a boundary and a near miss. Check which inputs are valid, return shape, and exact conditions for exceptions."
    };
    Some(format!("Found {stubs} public Python placeholder(s). Keep required interfaces. {note} Implement once, then review concrete risks. Respect intentional placeholders."))
}

pub(super) fn check(path: &str, before: &str, after: &str) -> Option<Review> {
    if before.len().max(after.len()) > LIMIT || after.trim().is_empty() {
        return None;
    }
    let path = Path::new(path);
    let current = parse_file(path, after).ok()?;
    if current.has_syntax_errors() {
        let mut error = current.tree.root_node();
        while !error.is_error() && !error.is_missing() {
            let mut cursor = error.walk();
            let next = error.children(&mut cursor).find(|n| n.has_error());
            let Some(next) = next else {
                break;
            };
            error = next;
        }
        let point = error.start_position();
        let finding = format!(
            "Saved file syntax check: tree-sitter reports {} near line {}, byte column {}. Inspect that region and correct unintended damage. Preserve intentional fixtures or dialects. No code ran.",
            if error.is_missing() { "a missing token" } else { "a parse error" },
            point.row + 1, point.column + 1
        );
        if !before.is_empty() && parse_file(path, before).ok()?.has_syntax_errors() {
            return Some(Review::Advisory(finding));
        }
        return Some(Review::Discrepancy(finding));
    }
    exceptions::wording(&current, before)
        .map(Review::Advisory)
        .or_else(|| interface(&current, before))
        .or_else(|| iteration::review(&current, before).map(Review::Advisory))
        .or_else(|| bindings::review(&current, before).map(Review::Advisory))
        .or_else(|| python_guards::review(&current, before).map(Review::Advisory))
        .or_else(|| grouping::review(&current, before).map(Review::Advisory))
        .or_else(|| state::aliasing(&current, before).map(Review::Advisory))
        .or_else(|| trace::repeated_result(&current, before).map(Review::Advisory))
}

fn interface(current: &ParsedFile, before: &str) -> Option<Review> {
    let path = &current.path;
    if matches!(
        current.language,
        LanguageId::JavaScript | LanguageId::TypeScript | LanguageId::Tsx
    ) && before.contains("export")
    {
        let original = parse_file(path, before).ok()?;
        if original.has_syntax_errors() {
            return None;
        }
        let new = direct_exports(current)?;
        let old = direct_exports(&original)?;
        if let Some((_, line)) = old.iter().find(|(name, _)| !new.contains_key(*name)) {
            return Some(Review::Advisory(format!(
                "The direct ES module export at original line {line} is no longer declared. Verify the public entry point and its callers. Keep intentional API changes."
            )));
        }
        return javascript::review(&original, current).map(Review::Advisory);
    }
    if current.language != LanguageId::Python {
        return None;
    }
    if !before.contains("def ") {
        return trace::lookup(current, true).map(Review::Advisory);
    }
    let original = parse_file(path, before).ok()?;
    if original.has_syntax_errors() {
        return None;
    }
    let old = functions(&original)?;
    let new = functions(current)?;
    for (key, prior) in old.iter().filter(|(_, f)| f.stub) {
        let reason = match new.get(key) {
            None => "no longer appears as a direct definition",
            Some(f) if f.arity != prior.arity => "now has a different parameter count",
            Some(f) if f.stub => "still has only a placeholder body",
            _ => continue,
        };
        return Some(Review::Advisory(format!(
            "The Python declaration at original line {} {reason}. Check the requested API and correct accidental omissions. Keep deliberate interface changes and intentional stubs.",
            prior.line
        )));
    }
    if old.values().any(|f| f.stub) {
        return exceptions::guards(current, &old)
            .or_else(|| returns::wrong_type(&original, current, &old))
            .or_else(|| trace::lookup(current, false))
            .map(Review::Advisory);
    }
    if before != current.source {
        if let Some(note) = acceptance::narrowing(&original, current) {
            return Some(Review::Advisory(note));
        }
        if let Some(note) = trace::lookup(current, true) {
            if trace::lookup(&original, true).is_none() {
                return Some(Review::Advisory(note));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trace_only_matching_field_access_in_distinct_methods_of_one_class() {
        let body = "class Cache:\n    def save(self, k, v):\n        self.private_key[k] = v\n    def load(self, k):\n        return self.private_key.get(k)";
        let hint = implementation_hint("lib.py", body).unwrap();
        assert!(
            hint.contains("line 3") && hint.contains("line 5") && !hint.contains("private_key")
        );
        let initial = "class Cache:\n    def load(self, k): pass\n";
        assert!(matches!(
            check("lib.py", initial, body),
            Some(Review::Advisory(_))
        ));
        assert!(check("lib.py", body, body).is_none());
        let direct = body.replace(".get(k)", "[k]");
        assert!(implementation_hint("lib.py", &direct).is_some());
        for other in [
            body.replace("    def load", "class Separate:\n    def load"),
            body.replace("private_key.get", "different.get"),
            body.replace(
                "return self.private_key.get(k)",
                "return 'self.private_key.get(k)'",
            ),
            body.replace("    def load(self, k):\n", ""),
        ] {
            assert!(implementation_hint("lib.py", &other).is_none());
        }
    }

    #[test]
    fn report_lost_static_exports_but_accept_changed_implementations() {
        let before = "export function old_api() {}\nexport default class A {}";
        for file in ["a.js", "a.mjs", "a.ts", "a.tsx"] {
            let Some(Review::Advisory(hint)) = check(file, before, "export default class B {}")
            else {
                panic!("{file}")
            };
            assert!(hint.contains("line 1") && !hint.contains("old_api"));
            assert!(check(
                file,
                before,
                "export const old_api = () => 1; export default class B {}"
            )
            .is_none());
            assert!(check(file, before, "export * from './lib'").is_none());
            assert!(check(
                file,
                before,
                "const fn = () => 1; export { fn as old_api, fn as default }"
            )
            .is_none());
            assert!(matches!(
                check(file, before, "export function old_api() {}"),
                Some(Review::Advisory(_))
            ));
        }
    }

    #[test]
    fn bounded_local_parse_catches_new_errors_without_including_source() {
        for (path, good, bad) in [
            ("a.py", "def x(): return 1", "def private_text(: return 2"),
            ("a.js", "function x() {}", "function private_text( {"),
            ("a.ts", "const x: number = 1", "const private_text: = ;"),
            ("a.tsx", "const x = <p />", "const private_text = <p>"),
            (
                "a.go",
                "package p\nfunc x() {}\n",
                "package p\nfunc private_text( {",
            ),
            ("a.rs", "fn x() {}", "fn private_text( {"),
            ("a.java", "class Foo {}", "class private_text {"),
        ] {
            let Some(Review::Discrepancy(note)) = check(path, good, bad) else {
                panic!("{path}")
            };
            assert!(note.contains("line ") && !note.contains("private_text"));
            assert!(matches!(
                check(path, bad, &(bad.to_owned() + "  ")),
                Some(Review::Advisory(_))
            ));
            assert!(check(path, bad, good).is_none());
        }
        assert!(check("x.txt", "", "def x(:").is_none());
        assert!(check("x.py", "", &"def x(:".repeat(6000)).is_none());
    }

    #[test]
    fn scaffold_checks_do_not_evaluate_code_or_confuse_methods_in_other_classes() {
        let before="class A:\n    def apply(self, x):\n        \"doc\"\n        pass\nclass B:\n    def apply(self,x): return x\n";
        assert!(implementation_hint("a.py", before)
            .unwrap()
            .contains("1 public"));
        for (replacement, reason) in [
            ("class B:\n    def apply(self,x): return x", "no longer"),
            ("class A:\n    def apply(self): return 1", "parameter count"),
            (
                "class A:\n    def apply(self,x): raise NotImplementedError",
                "placeholder body",
            ),
        ] {
            let Some(Review::Advisory(note)) = check("a.py", before, replacement) else {
                panic!()
            };
            assert!(note.contains(reason));
        }
        let good = before.replace("pass", "return x");
        assert!(check("a.py", before, &good).is_none());
        for source in [
            good.as_str(),
            "class Error(Exception): pass",
            "def use():\n    if False: pass\n    return 0",
            "def hidden(): return 'pass'",
            "def _internal(): pass",
            "@abstractmethod\ndef planned(): pass",
        ] {
            assert!(implementation_hint("a.py", source).is_none());
        }
    }
}
