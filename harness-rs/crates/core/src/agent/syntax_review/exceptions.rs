//! Show the control-flow consequence of a literal-only change, and highlight
//! a pair of guards worth tracing in a newly implemented API. These are review
//! prompts, never test outcomes. No messages or identifiers are copied.
use super::{BTreeMap, Function, LanguageId, ParsedFile};
use std::ops::Range;
use worldbase_coding::smart_editor::parse_file;

fn literal(file: &ParsedFile, offset: usize) -> Option<(Range<usize>, usize)> {
    let mut node = file
        .tree
        .root_node()
        .named_descendant_for_byte_range(offset, offset + 1)?;
    while node.kind() != "string" {
        node = node.parent()?;
    }
    // Ignore interpolations, bytes, format strings, concatenations, computed
    // arguments and constructors called somewhere other than a direct raise.
    let raw = file.source.get(node.byte_range())?;
    if !raw.starts_with(['\'', '"']) || raw.contains(['\r', '\n']) {
        return None;
    }
    let args = node.parent()?;
    let call = args.parent()?;
    let exit = call.parent()?;
    let ctor = match (file.language, exit.kind(), call.kind(), args.kind()) {
        (LanguageId::Python, "raise_statement", "call", "argument_list") => {
            call.child_by_field_name("function")?
        }
        (
            LanguageId::JavaScript | LanguageId::TypeScript | LanguageId::Tsx,
            "throw_statement",
            "new_expression",
            "arguments",
        ) => call.child_by_field_name("constructor")?,
        _ => return None,
    };
    if ctor.kind() != "identifier" || args.named_child_count() != 1 || exit.named_child_count() != 1
    {
        return None;
    }
    Some((node.byte_range(), exit.start_position().row + 1))
}

pub(super) fn wording(current: &ParsedFile, before: &str) -> Option<String> {
    match current.language {
        LanguageId::Python if current.source.contains("raise ") => {}
        LanguageId::JavaScript | LanguageId::TypeScript | LanguageId::Tsx
            if current.source.contains("throw ") => {}
        _ => return None,
    }
    let first = before
        .bytes()
        .zip(current.source.bytes())
        .position(|(a, b)| a != b)?;
    let (new, line) = literal(current, first)?;
    let prior = parse_file(&current.path, before).ok()?;
    if prior.has_syntax_errors() {
        return None;
    }
    let (old, _) = literal(&prior, first)?;
    if before.get(..old.start)? != current.source.get(..new.start)?
        || before.get(old.end..)? != current.source.get(new.end..)?
    {
        return None;
    }
    Some(format!("Only an exception message changed on line {line}. The same branch still raises the same exception type. If wording was the requirement, keep it. Otherwise trace the failing input and verify whether that path should raise, return a value or continue."))
}

pub(super) fn guards(file: &ParsedFile, old: &BTreeMap<(&str, &str), Function>) -> Option<String> {
    if file.language != LanguageId::Python
        || !file.source.contains("raise ")
        || !file.source.contains('[')
    {
        return None;
    }
    let mut scopes = vec![("", file.tree.root_node())];
    while let Some((owner, scope)) = scopes.pop() {
        let mut cursor = scope.walk();
        for decl in scope.named_children(&mut cursor) {
            if decl.kind() != "function_definition"
                && !(decl.kind() == "class_definition" && owner.is_empty())
            {
                continue;
            }
            let name = file
                .source
                .get(decl.child_by_field_name("name")?.byte_range())?;
            let body = decl.child_by_field_name("body")?;
            if decl.kind() == "class_definition" {
                scopes.push((name, body));
                continue;
            }
            if !old.get(&(owner, name)).is_some_and(|f| f.stub) {
                continue;
            }
            let mut statements = body.walk();
            let mut previous = BTreeMap::new();
            let mut pair = None;
            for guard in body.named_children(&mut statements) {
                if guard.kind() == "return_statement" {
                    if let Some((a, b)) = pair {
                        return Some(format!("The guards on lines {a} and {b} raise the same exception type. The second checks a retrieved value. Trace invalid input separately from valid input with no matching result. Verify the documented return shape and when raising is required."));
                    }
                    break;
                }
                if guard.kind() != "if_statement"
                    || guard.child_by_field_name("alternative").is_some()
                {
                    continue;
                }
                let branch = guard.child_by_field_name("consequence")?;
                let exit = branch.named_child(0)?;
                if branch.named_child_count() != 1 || exit.kind() != "raise_statement" {
                    continue;
                }
                let Some(call) = exit.named_child(0).filter(|c| c.kind() == "call") else {
                    continue;
                };
                let kind = call.child_by_field_name("function")?;
                if kind.kind() != "identifier" {
                    continue;
                }
                let label = file.source.get(kind.byte_range())?;
                let line = guard.start_position().row + 1;
                if let Some(&a) = previous.get(label) {
                    let cond = guard.child_by_field_name("condition")?;
                    if cond.descendant_count() > 128 {
                        continue;
                    }
                    let mut todo = vec![cond];
                    while let Some(test) = todo.pop() {
                        match test.kind() {
                            "subscript" => {
                                pair.get_or_insert((a, line));
                                break;
                            }
                            "comparison_operator"
                            | "not_operator"
                            | "parenthesized_expression"
                            | "boolean_operator" => {
                                let mut c = test.walk();
                                todo.extend(test.named_children(&mut c));
                            }
                            _ => {}
                        }
                    }
                }
                previous.insert(label, line);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::output_review::Review;
    use std::path::Path;

    fn hint(path: &str, before: &str, after: &str) -> Option<String> {
        let current = parse_file(Path::new(path), after).unwrap();
        wording(&current, before)
    }

    #[test]
    fn one_direct_string_argument_only_including_unicode_and_empty_text() {
        for (file, src) in [
            ("test.py", "def load():\n    raise LookupError('未找到')\n"),
            (
                "test.js",
                "function read() {\n throw new Error('未找到')\n}",
            ),
            ("test.ts", "if (bad) {\n throw new CustomError('未找到')\n}"),
        ] {
            for replacement in ["未找到条目", "未查到", "", r"bad\ninput"] {
                let after = src.replace("未找到", replacement);
                let finding = hint(file, src, &after).unwrap();
                assert!(finding.contains("line 2") && !finding.contains("未找到"));
                assert!(matches!(
                    super::super::check(file, src, &after),
                    Some(Review::Advisory(_))
                ));
            }
            assert!(hint(file, src, src).is_none());
            assert!(hint(
                file,
                src,
                &src.replace("Error('未找到')", "Failure('other')")
            )
            .is_none());
        }
    }

    #[test]
    fn no_control_flow_claim_for_other_edits_or_dynamic_messages() {
        for (file, src) in [
            ("test.py", "raise ValueError(f'{private}')"),
            ("test.py", "raise ValueError('private', a)"),
            ("test.py", "def f(): return ValueError('private')"),
            ("test.py", "raise ValueError('private' + x)"),
            ("test.py", "raise ValueError('private') from inner"),
            ("test.py", "raise ValueError(to_text('private'))"),
            ("test.py", "# raise ValueError('private')"),
            ("test.js", "throw new Error(\u{0060}private\u{0060})"),
            ("test.ts", "throw new Error('private', {cause: e})"),
            ("test.ts", "const err = new Error('private')"),
        ] {
            let after = src.replace("private", "value");
            assert!(hint(file, src, &after).is_none(), "{src}");
        }
        let code = "if n<0: raise ValueError('negative')";
        assert!(hint("test.py", code, "if n<=0: raise ValueError('not positive')").is_none());
        assert!(hint("test.py", code, "if n<0: raise ValueError('bad')\nx=2").is_none());
    }

    #[test]
    fn pairs_must_belong_to_a_single_newly_implemented_function() {
        let stub = "class Index:\n    def get(self, i): pass";
        let body="class Index:\n    def get(self, i):\n        if i<0: raise IndexError('invalid')\n        if self.items[i] == 0: raise IndexError('zero')\n        return self.items[i]";
        let Some(Review::Advisory(note)) = super::super::check("a.py", stub, body) else {
            panic!()
        };
        assert!(note.contains("lines 3 and 4") && !note.contains("items"));
        let check = |text: &str| {
            let file = parse_file(Path::new("a.py"), text).unwrap();
            let prior = parse_file(Path::new("a.py"), stub).unwrap();
            guards(&file, &super::super::functions(&prior).unwrap())
        };
        for source in [
            body.replace("self.items[i] == 0", "i > 5"),
            body.replace("raise IndexError('zero')", "raise LookupError('zero')"),
            body.replace(
                "if self.items",
                "return 1\n    def other(self,i):\n        if self.items",
            ),
            body.replace("return self.items[i]", "pass"),
            body.replace("self.items[i] == 0", "'text[i]' == k"),
        ] {
            assert!(check(&source).is_none(), "{source}");
        }
        assert!(super::super::check("a.py", body, &body.replace("0: raise", "1: raise")).is_none());
    }
}
