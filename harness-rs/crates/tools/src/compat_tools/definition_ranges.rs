//! Optional, copyable line bounds for a follow-up read. Work only with the
//! matched in-memory snapshot, never the filesystem or the read-permission set.
mod context;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use worldbase_coding::smart_editor::{parse_file, LanguageId};
use worldbase_search::GrepHit;

const MAX_FILES: usize = 8;
const MAX_BYTES: usize = 512 * 1024;
const MAX_HINTS: usize = 12;

#[derive(Default)]
pub(super) struct Definitions {
    files: usize,
    bytes: usize,
    hints: usize,
    context: Option<context::Context>,
    qualified: Vec<Value>,
    by_file: BTreeMap<String, BTreeMap<u64, (usize, usize)>>,
}

impl Definitions {
    pub(super) fn new(include_functions: bool) -> Self {
        Self {
            context: include_functions.then(context::Context::default),
            ..Self::default()
        }
    }

    fn limit(&self) -> usize {
        if self.context.is_some() {
            context::MAX_BODIES
        } else {
            MAX_HINTS
        }
    }

    fn full(&self) -> bool {
        self.hints >= self.limit() && self.context.as_ref().is_none_or(context::Context::full)
    }

    pub(super) fn attach_context(self, receipt: &mut Value) {
        if let Some(context) = self.context {
            context.attach(receipt);
        }
        // Preserve all normal matches, optional expanded bodies, and range
        // hints. Only add identifiers if space remains for the entire group.
        if !self.qualified.is_empty() {
            let names = Value::Array(self.qualified);
            let cost = names.to_string().len() + 24;
            if cost <= 2400 && receipt.to_string().len() + cost <= 26_000 {
                receipt["qualified_symbols"] = names;
            }
        }
    }

    pub(super) fn observe(&mut self, source: &str, hits: &[GrepHit]) {
        let Some(first) = hits.first() else { return };
        let file = Path::new(&first.path);
        if self.files >= MAX_FILES
            || source.len() > MAX_BYTES - self.bytes
            || self.full()
            || first.path.contains('\u{fffd}')
            || LanguageId::from_path(file).is_err()
        {
            return;
        }
        self.files += 1;
        self.bytes += source.len();
        let Ok(parsed) = parse_file(file, source) else {
            return;
        };
        if parsed.has_syntax_errors() {
            return;
        }

        if self.qualified.len() < 24 {
            for (line, symbol) in super::source_outline::qualified::matches(&parsed, hits) {
                self.qualified
                    .push(json!({"file":first.path,"line":line,"symbol":symbol}));
                if self.qualified.len() >= 24 {
                    break;
                }
            }
        }

        // Search supplies matches from one file in ascending line order.
        let mut offset = 0;
        let mut pending = hits.iter().peekable();
        let mut bounds = BTreeMap::new();
        for (index, raw) in source.split_inclusive('\n').enumerate() {
            let Some(hit) = pending.peek() else { break };
            let base = offset;
            offset += raw.len();
            if index as u64 + 1 != hit.line {
                continue;
            }
            let hit = pending.next().unwrap();
            let code = raw.trim_start();
            let Some(ch) = code.chars().next() else {
                continue;
            };
            let start = base + raw.len() - code.len();
            let Some(mut node) = parsed
                .tree
                .root_node()
                .named_descendant_for_byte_range(start, start + ch.len_utf8())
            else {
                continue;
            };
            for _ in 0..48 {
                // A declaration may begin before its function value, e.g. "export const f = ...".
                let function = match node.kind() {
                    "function_definition"
                    | "function_declaration"
                    | "method_declaration"
                    | "function_item"
                    | "method_definition"
                    | "constructor_declaration"
                    | "arrow_function"
                    | "function_expression"
                    | "generator_function_declaration" => true,
                    "decorated_definition" => node
                        .child_by_field_name("definition")
                        .is_some_and(|n| n.kind() == "function_definition"),
                    "variable_declarator" => node.child_by_field_name("value").is_some_and(|n| {
                        matches!(n.kind(), "arrow_function" | "function_expression")
                    }),
                    "export_statement" | "lexical_declaration" | "variable_declaration" => {
                        let d = node.child_by_field_name("declaration").unwrap_or(node);
                        matches!(
                            d.kind(),
                            "function_declaration" | "generator_function_declaration"
                        ) || (d.named_child_count() == 1
                            && d.named_child(0)
                                .and_then(|n| n.child_by_field_name("value"))
                                .is_some_and(|n| {
                                    matches!(n.kind(), "arrow_function" | "function_expression")
                                }))
                    }
                    _ => false,
                };
                if function {
                    while let Some(parent) = node.parent() {
                        if !matches!(
                            parent.kind(),
                            "decorated_definition"
                                | "export_statement"
                                | "variable_declarator"
                                | "lexical_declaration"
                                | "variable_declaration"
                        ) {
                            break;
                        }
                        if matches!(
                            parent.kind(),
                            "lexical_declaration" | "variable_declaration"
                        ) && parent.named_child_count() != 1
                        {
                            break;
                        }
                        node = parent;
                    }
                    let from = node.start_position().row + 1;
                    let finish = node.end_position();
                    let to = finish.row + usize::from(finish.column != 0);
                    let lines = to.saturating_sub(from) + 1;
                    let line = index + 1;
                    let visible = from >= line.saturating_sub(hit.context_before.len())
                        && to <= line + hit.context_after.len();
                    if from <= line && line <= to && lines <= 240 {
                        if let Some(context) = &mut self.context {
                            context.capture(source, hit, from, lines);
                        }
                    }
                    if self.hints < self.limit()
                        && (5..=240).contains(&lines)
                        && !visible
                        && !bounds.values().any(|&pair| pair == (from, lines))
                    {
                        bounds.insert(hit.line, (from, lines));
                        self.hints += 1;
                    }
                    break;
                }
                let Some(parent) = node.parent() else { break };
                node = parent;
            }
            if self.full() {
                break;
            }
        }
        if !bounds.is_empty() {
            self.by_file.insert(first.path.clone(), bounds);
        }
    }

    pub(super) fn annotate(&self, hit: &GrepHit, row: &mut Value) {
        if let Some((from, lines)) = self.by_file.get(&hit.path).and_then(|f| f.get(&hit.line)) {
            row["read_definition"] = json!({"start_line": from, "max_lines": lines});
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(path: &str, line: u64) -> GrepHit {
        GrepHit {
            path: path.into(),
            line,
            text: "clipped".into(),
            context_before: vec![],
            context_after: vec![],
        }
    }

    fn hint(path: &str, text: &str, line: u64) -> Value {
        let mut defs = Definitions::default();
        let h = hit(path, line);
        defs.observe(text, std::slice::from_ref(&h));
        let mut row = json!({});
        defs.annotate(&h, &mut row);
        row["read_definition"].clone()
    }

    #[test]
    fn repeated_methods_can_be_distinguished_in_default_and_expanded_grep() {
        let src="class A:\n    def work(self): pass\nclass B:\n    @staticmethod\n    def work(): pass\n    def skip(self): pass\n";
        for expand in [false, true] {
            let mut defs = Definitions::new(expand);
            defs.observe(src, &[hit("t.py", 2), hit("t.py", 5), hit("t.py", 6)]);
            let mut view = json!({"matches":[]});
            defs.attach_context(&mut view);
            assert_eq!(
                view["qualified_symbols"],
                json!([
                    {"file":"t.py","line":2,"symbol":"A.work"},
                    {"file":"t.py","line":5,"symbol":"B.work"}
                ])
            );
        }
    }

    #[test]
    fn qualified_grep_never_picks_an_overload_a_call_site_or_an_omitted_declaration() {
        let src="class A:\n    def save(self): pass\n    def save(self): pass\nclass B:\n    def save(self): pass\nB().save()\n";
        let mut defs = Definitions::default();
        defs.observe(src, &[hit("a.py", 2), hit("a.py", 5), hit("a.py", 6)]);
        let mut view = json!({});
        defs.attach_context(&mut view);
        assert_eq!(
            view["qualified_symbols"],
            json!([{"file":"a.py","line":5,"symbol":"B.save"}])
        );
        for (text, rows) in [
            (src, vec![hit("a.py", 5), hit("a.py", 6)]),
            ("a = (\n", vec![hit("a.py", 1), hit("a.py", 2)]),
            (src, vec![hit("a.py", 2), hit("a.py", 3)]),
        ] {
            let mut defs = Definitions::default();
            defs.observe(text, &rows);
            let mut view = json!({});
            defs.attach_context(&mut view);
            assert!(view.get("qualified_symbols").is_none());
        }
        let mut defs = Definitions::default();
        defs.observe(src, &[hit("a.py", 2), hit("a.py", 5)]);
        let mut view = json!({"content":"a".repeat(26_000)});
        defs.attach_context(&mut view);
        assert!(view.get("qualified_symbols").is_none());
    }

    #[test]
    fn definition_ranges_include_decorators_exports_and_the_nearest_nested_function() {
        let py = "class Total:\r\n    @staticmethod\r\n    def price(x):\r\n        if x:\r\n            价格 = 4\r\n            return 价格\r\n        return 0\r\n\r\nother = 0";
        for line in [2, 3, 5, 6, 7] {
            assert_eq!(
                hint("a.py", py, line),
                json!({"start_line":2,"max_lines":6}),
                "line {line}"
            );
        }
        assert_eq!(hint("a.py", py, 9), Value::Null);
        let ts =
            "export const f = (x: number) => {\n  if (x) {\n    return x;\n  }\n  return 10;\n};";
        for line in [1, 3, 6] {
            assert_eq!(
                hint("a.ts", ts, line),
                json!({"start_line":1,"max_lines":6})
            );
        }
        let rs = "fn outer() {\n  fn inner() {\n    let n = 2;\n    if n > 1 {\n        return;\n    }\n  }\n  inner();\n}\n";
        assert_eq!(hint("a.rs", rs, 5), json!({"start_line":2,"max_lines":6}));
        assert_eq!(hint("a.rs", rs, 8), json!({"start_line":1,"max_lines":9}));
        let go = "package p\nfunc (t *T) Total() int {\n if t == nil {\n  return 0\n }\n return t.X\n}\n";
        assert_eq!(hint("a.go", go, 4), json!({"start_line":2,"max_lines":6}));
        let java =
            "class T {\n public int total() {\n if (x == 0) {\n return 0;\n }\n return x;\n }\n}\n";
        assert_eq!(
            hint("T.java", java, 4),
            json!({"start_line":2,"max_lines":6})
        );
    }

    #[test]
    fn definition_ranges_omit_visible_repeated_large_invalid_or_unsupported_definitions() {
        let src = "def f():\n    a = 1\n    b = 2\n    c = 3\n    return a";
        assert_eq!(hint("a.txt", src, 2), Value::Null);
        assert_eq!(hint("a.py", &format!("{src}\nif ("), 2), Value::Null);
        assert_eq!(
            hint("a.py", &format!("{src}\n{}", "    pass\n".repeat(238)), 2),
            Value::Null
        );
        assert_eq!(hint("a.py", "def f():\n    return 2", 1), Value::Null);
        let mut hits = vec![hit("a.py", 3), hit("a.py", 4), hit("a.py", 5)];
        hits[0].context_before = vec![String::new(); 2];
        hits[0].context_after = vec![String::new(); 2];
        let mut defs = Definitions::default();
        defs.observe(src, &hits);
        assert_eq!(defs.hints, 1);
        assert_eq!(defs.by_file["a.py"].get(&4), Some(&(1, 5)));
        for n in 0..20 {
            defs.observe(src, &[hit(&format!("b{n}.py"), 1)]);
        }
        assert_eq!(defs.files, MAX_FILES);
        let mut limited = Definitions::default();
        limited.observe(&" ".repeat(MAX_BYTES + 1), &[hit("a.py", 1)]);
        assert_eq!(limited.files, 0);
        limited.observe(
            &format!("{}\n", src).repeat(20),
            &(0..20).map(|n| hit("a.py", 1 + n * 5)).collect::<Vec<_>>(),
        );
        assert_eq!(limited.hints, MAX_HINTS);
    }
}
