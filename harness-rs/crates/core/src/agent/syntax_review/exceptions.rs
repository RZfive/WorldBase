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

#[derive(Default)]
struct LocalHelpers<'a> {
    calls: BTreeMap<(&'a str, &'a str), usize>,
    lookups: BTreeMap<(&'a str, &'a str), usize>,
}

// A validation helper often ends without an explicit return. Consider it
// only for a direct, standalone self._helper(...) just before a newly
// implemented public method returns. Report the call site as a lead, not
// proof of dynamic dispatch. Limit the scan to plain, unambiguous classes.
fn direct_helpers<'a>(
    file: &'a ParsedFile,
    old: &BTreeMap<(&str, &str), Function>,
) -> Option<LocalHelpers<'a>> {
    let root = file.tree.root_node();
    let mut helpers = LocalHelpers::default();
    let mut classes = std::collections::BTreeSet::new();
    let mut cursor = root.walk();
    for class in root.named_children(&mut cursor) {
        if class.kind() != "class_definition" || class.child_by_field_name("superclasses").is_some()
        {
            continue;
        }
        let owner = file
            .source
            .get(class.child_by_field_name("name")?.byte_range())?;
        if !classes.insert(owner) {
            return None;
        }
        let body = class.child_by_field_name("body")?;
        let mut names = std::collections::BTreeSet::new();
        let mut methods = body.walk();
        for method in body
            .named_children(&mut methods)
            .filter(|n| n.kind() == "function_definition")
        {
            let name = file
                .source
                .get(method.child_by_field_name("name")?.byte_range())?;
            if !names.insert(name) {
                return None;
            }
            let stub = old.get(&(owner, name)).is_some_and(|f| f.stub);
            let private = name.starts_with('_') && !name.starts_with("__");
            if !stub && !private {
                continue;
            }
            let params = method.child_by_field_name("parameters")?;
            if params
                .named_child(0)
                .and_then(|n| file.source.get(n.byte_range()))
                != Some("self")
            {
                continue;
            }
            let block = method.child_by_field_name("body")?;
            let mut statements = block.walk();
            let tail = block
                .named_children(&mut statements)
                .filter(|n| n.kind() != "comment")
                .collect::<Vec<_>>();
            let [.., stmt, ret] = tail.as_slice() else {
                continue;
            };
            // A private lookup can have a docstring, a single guarded
            // subscript return and an explicit None fallback. Do not infer
            // the result of arbitrary helpers or execute a descriptor.
            if private
                && (tail.len() == 2
                    || (tail.len() == 3
                        && tail[0].kind() == "expression_statement"
                        && tail[0].named_child(0).is_some_and(|n| n.kind() == "string")))
                && stmt.kind() == "if_statement"
                && stmt.child_by_field_name("alternative").is_none()
                && ret.kind() == "return_statement"
                && ret.named_child(0).is_some_and(|n| n.kind() == "none")
                && params.named_child_count() > 1
            {
                let then = stmt.child_by_field_name("consequence")?;
                let mut c = params.walk();
                if then.named_child_count() == 1
                    && then.named_child(0)?.kind() == "return_statement"
                    && then
                        .named_child(0)?
                        .named_child(0)
                        .is_some_and(|n| n.kind() == "subscript")
                    && params
                        .named_children(&mut c)
                        .all(|n| n.kind() == "identifier")
                {
                    helpers
                        .lookups
                        .insert((owner, name), params.named_child_count() - 1);
                }
            }
            if !stub || stmt.kind() != "expression_statement" || ret.kind() != "return_statement" {
                continue;
            }
            let Some(call) = stmt.named_child(0).filter(|n| n.kind() == "call") else {
                continue;
            };
            let Some(attr) = call
                .child_by_field_name("function")
                .filter(|n| n.kind() == "attribute")
            else {
                continue;
            };
            let object = file
                .source
                .get(attr.child_by_field_name("object")?.byte_range())?;
            let helper = file
                .source
                .get(attr.child_by_field_name("attribute")?.byte_range())?;
            if object == "self" && helper.starts_with('_') && !helper.starts_with("__") {
                helpers
                    .calls
                    .insert((owner, helper), stmt.start_position().row + 1);
            }
        }
    }
    Some(helpers)
}

fn pair_note(a: usize, b: usize, caller: Option<usize>) -> String {
    let start = caller
        .map(|line| format!("Trace the helper called on line {line}. "))
        .unwrap_or_default();
    format!("{start}The guards on lines {a} and {b} raise the same exception type. The second checks a retrieved value. Trace invalid input separately from valid input with no matching result. Verify the documented return shape, exact wording and when raising is required.")
}

pub(super) fn guards(file: &ParsedFile, old: &BTreeMap<(&str, &str), Function>) -> Option<String> {
    if file.language != LanguageId::Python
        || !file.source.contains("raise ")
        || !file.source.contains('[')
    {
        return None;
    }
    let helpers = direct_helpers(file, old).unwrap_or_default();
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
            let caller = helpers.calls.get(&(owner, name)).copied();
            if caller.is_none() && !old.get(&(owner, name)).is_some_and(|f| f.stub) {
                continue;
            }
            let mut statements = body.walk();
            let mut previous = BTreeMap::new();
            let mut pair = None;
            let mut assigned = None;
            for guard in body.named_children(&mut statements) {
                if guard.kind() == "comment" {
                    continue;
                }
                // Only use an immediately preceding direct subscript
                // assignment. Never follow rebinding or nested scopes.
                let alias = assigned.take();
                if guard.kind() == "expression_statement" {
                    if let Some(stmt) = guard.named_child(0).filter(|s| s.kind() == "assignment") {
                        let left = stmt.child_by_field_name("left")?;
                        if left.kind() == "identifier"
                            && stmt
                                .child_by_field_name("right")
                                .is_some_and(|r| r.kind() == "subscript")
                        {
                            assigned = file.source.get(left.byte_range());
                        }
                    }
                    continue;
                }
                if guard.kind() == "return_statement" {
                    if let Some((a, b)) = pair {
                        return Some(pair_note(a, b, caller));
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
                            "identifier"
                                if alias.is_some()
                                    && alias == file.source.get(test.byte_range()) =>
                            {
                                pair.get_or_insert((a, line));
                                break;
                            }
                            "call" if !helpers.lookups.is_empty() => {
                                let func = test.child_by_field_name("function")?;
                                if func.kind() != "attribute"
                                    || file
                                        .source
                                        .get(func.child_by_field_name("object")?.byte_range())?
                                        != "self"
                                {
                                    continue;
                                }
                                let key = file
                                    .source
                                    .get(func.child_by_field_name("attribute")?.byte_range())?;
                                let args = test.child_by_field_name("arguments")?;
                                let mut c = args.walk();
                                if helpers.lookups.get(&(owner, key))
                                    == Some(&args.named_child_count())
                                    && args
                                        .named_children(&mut c)
                                        .all(|n| n.kind() == "identifier")
                                {
                                    pair.get_or_insert((a, line));
                                    break;
                                }
                            }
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
            if let (Some(_), Some((a, b))) = (caller, pair) {
                return Some(pair_note(a, b, caller));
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
    fn a_recent_lookup_may_be_checked_locally_or_by_a_private_helper() {
        let stub = "class Table:\n    def row(self, i): pass";
        let code = "class Table:\n    def row(self, i):\n        self._check(i)\n        return self.rows[i]\n    def _check(self, i):\n        if i < 0: raise IndexError('outside')\n        entry = self.rows[i]\n        # a stored value\n        if entry is None: raise IndexError('absent')\n";
        let Some(Review::Advisory(note)) = super::super::check("table.py", stub, code) else {
            panic!("expected a helper trace")
        };
        assert!(note.contains("line 3") && note.contains("lines 6 and 9"));
        for private in ["rows", "outside", "entry", "absent", "_check"] {
            assert!(!note.contains(private));
        }
        let direct = "class Table:\n    def row(self, i):\n        if i < 0: raise IndexError('outside')\n        value = self.rows[i]\n        if not value: raise IndexError('empty')\n        return value";
        let Some(Review::Advisory(note)) = super::super::check("table.py", stub, direct) else {
            panic!("expected local flow")
        };
        assert!(note.contains("lines 3 and 5") && !note.contains("helper"));
        let old = parse_file(Path::new("table.py"), stub).unwrap();
        let prior = super::super::functions(&old).unwrap();
        for changed in [
            code.replace("self._check(i)", "other._check(i)"),
            code.replace("self._check(i)", "self._other(i)"),
            code.replace("entry is None", "other is None"),
            code.replace("entry = self.rows[i]", "entry = i"),
            code.replace(
                "entry = self.rows[i]",
                "entry = self.rows[i]\n        entry = other",
            ),
            code.replace("self._check(i)", "self._check(i)\n        other()"),
            code.replace("class Table:", "class Table(Base):"),
            code.replace("def _check", "def _check(self,i): pass\n    def _check"),
            code.replace("    def _check", "class Separate:\n    def _check"),
            code.replace("entry is None", "check(entry)"),
            code.replace("IndexError('absent')", "KeyError('absent')"),
        ] {
            let file = parse_file(Path::new("table.py"), &changed).unwrap();
            assert!(!file.has_syntax_errors(), "{changed}");
            assert!(guards(&file, &prior).is_none(), "{changed}");
        }
    }

    #[test]
    fn distinguish_input_validation_from_a_direct_optional_lookup() {
        let stub = "class Catalog:\n    def item(self, k): pass";
        let code = "class Catalog:
    def item(self, k):
        if not isinstance(k, int): raise ValueError('kind')
        if self._fetch(k) != 0: raise ValueError('slot')
        return ('ready', k)
    def _fetch(self, n):
        if 0 <= n < len(self.data):
            return self.data[n]
        return None";
        let original = parse_file(Path::new("record.py"), stub).unwrap();
        let old = super::super::functions(&original).unwrap();
        let inspect = |text: &str| {
            let file = parse_file(Path::new("record.py"), text).unwrap();
            assert!(!file.has_syntax_errors());
            guards(&file, &old)
        };
        let note = inspect(code).expect("a lookup used as an input guard");
        assert!(note.contains("lines 3 and 4") && note.contains("valid input"));
        assert!(!note.contains("slot") && !note.contains("_fetch"));
        for changed in [
            code.replace("self._fetch(k)", "other._fetch(k)"),
            code.replace("self._fetch(k)", "self._fetch(k, 5)"),
            code.replace("self._fetch(k)", "self._fetch(*k)"),
            code.replace("self._fetch(k)", "self._another(k)"),
            code.replace("return self.data[n]", "return n + 1"),
            code.replace("return None", "return cached"),
            code.replace("def _fetch", "def _fetch(self, n): pass\n    def _fetch"),
            code.replace("    def _fetch", "class Separate:\n    def _fetch"),
            code.replace("class Catalog:", "class Catalog(Base):"),
            code.replace("def _fetch(self, n)", "def _fetch(cls, n)"),
            code.replace("ValueError('slot')", "KeyError('slot')"),
            code.replace("raise ValueError('slot')", "return ('unknown', None)"),
        ] {
            assert_eq!(inspect(&changed), None, "{changed}");
        }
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
