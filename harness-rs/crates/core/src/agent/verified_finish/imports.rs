//! Compare direct imports between consecutive, verified module saves. This
//! is a check of saved snapshots, never an import, a disk read or a reason
//! to treat a dynamic package as broken. Retain only bounded symbol indexes.
mod calls;
mod esm;
use super::{ContentBlock, LlmMessage, LlmRole, Value, TOOL_RESULT_INLINE_THRESHOLD_CHARS};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use worldbase_coding::smart_editor::parse_file;

const LIMIT: usize = 8;

#[derive(Default)]
pub(in super::super) struct Modules(BTreeMap<String, Module>);

struct Module {
    exports: Option<BTreeSet<String>>,
    imports: Vec<Import>,
    calls: calls::Index,
}

struct Import {
    module: String,
    symbol: String,
    local: String,
    line: usize,
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && !s.as_bytes()[0].is_ascii_digit()
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn index(source: &str) -> Option<Module> {
    if source.len() > 32_768 {
        return None;
    }
    let file = parse_file(Path::new("module.py"), source).ok()?;
    if file.has_syntax_errors() {
        return None;
    }
    let mut symbols = BTreeSet::new();
    let mut imports = vec![];
    let mut simple = true;
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    for node in root.named_children(&mut cursor) {
        match node.kind() {
            "comment" | "pass_statement" => continue,
            "function_definition" | "class_definition" => {
                let name = source.get(node.child_by_field_name("name")?.byte_range())?;
                simple &= identifier(name) && name != "__getattr__";
                symbols.insert(name.to_owned());
            }
            "expression_statement" => {
                let stmt = node.named_child(0)?;
                if stmt.kind() == "string" {
                    continue;
                }
                if stmt.kind() != "assignment" {
                    simple = false;
                    continue;
                }
                let name = source.get(stmt.child_by_field_name("left")?.byte_range())?;
                simple &= identifier(name)
                    && stmt
                        .child_by_field_name("right")
                        .is_some_and(|n| n.kind() != "assignment");
                symbols.insert(name.to_owned());
            }
            "import_statement" | "import_from_statement" => {
                let origin = node
                    .child_by_field_name("module_name")
                    .and_then(|n| source.get(n.byte_range()))
                    .filter(|s| identifier(s));
                let mut c = node.walk();
                let mut found = false;
                for name in node.children_by_field_name("name", &mut c) {
                    found = true;
                    let raw = name.child_by_field_name("name").unwrap_or(name);
                    let raw = source.get(raw.byte_range())?;
                    let bound = name
                        .child_by_field_name("alias")
                        .and_then(|n| source.get(n.byte_range()))
                        .unwrap_or(raw);
                    simple &= identifier(bound);
                    symbols.insert(bound.to_owned());
                    if let Some(origin) = origin.filter(|_| identifier(raw)) {
                        imports.push(Import {
                            module: origin.to_owned(),
                            symbol: raw.to_owned(),
                            local: bound.to_owned(),
                            line: name.start_position().row + 1,
                        });
                    }
                }
                simple &= found;
            }
            // Unknown bindings, conditional exports, decorated definitions,
            // wildcard imports and dynamic hooks are deliberately inconclusive.
            _ => simple = false,
        }
        if imports.len() > 64 || symbols.len() > 128 {
            return None;
        }
    }
    Some(Module {
        exports: simple.then_some(symbols),
        calls: if simple {
            calls::Index::build(&file, &imports).unwrap_or_default()
        } else {
            Default::default()
        },
        imports,
    })
}

fn advise(part: &mut ContentBlock, note: String) -> bool {
    let ContentBlock::ToolResult { content, .. } = part else {
        return false;
    };
    let Ok(mut result) = serde_json::from_str::<Value>(content) else {
        return false;
    };
    if result.get("output_review").is_some() {
        return false;
    }
    // Never displace a reminder about outstanding files with this check.
    if result["next_step"] == super::NEXT_STEP {
        if let Some(fields) = result.as_object_mut() {
            fields.remove("next_step");
        }
    }
    result["output_review"] = Value::String(note);
    let encoded = result.to_string();
    if encoded.chars().count() > TOOL_RESULT_INLINE_THRESHOLD_CHARS {
        return false;
    }
    *content = encoded;
    true
}

impl Modules {
    // The caller has already matched candidate IDs against successful native
    // executions. Require the whole batch, including untruncated readback.
    pub(in super::super) fn review(&mut self, messages: &mut [LlmMessage], ids: &[String]) {
        let mut prior = std::mem::take(&mut self.0);
        let Some(LlmMessage {
            role: LlmRole::User,
            content,
        }) = messages.last_mut()
        else {
            return;
        };
        let mut pending: BTreeSet<_> = ids.iter().map(String::as_str).collect();
        if !(1..=LIMIT).contains(&ids.len())
            || pending.len() != ids.len()
            || ids.len() != content.len()
        {
            return;
        }
        let mut batch = BTreeMap::new();
        let mut family = None;
        for (i, part) in content.iter().enumerate() {
            let ContentBlock::ToolResult {
                tool_use_id,
                content,
                is_error: false,
            } = part
            else {
                return;
            };
            if !pending.remove(tool_use_id.as_str()) {
                return;
            }
            let Ok(r) = serde_json::from_str::<Value>(content) else {
                return;
            };
            if r["success"] != true || r["verified"] != true || r["content_truncated"] != false {
                return;
            }
            let (Some(path), Some(source)) = (r["file_path"].as_str(), r["after_content"].as_str())
            else {
                return;
            };
            // Python keys are bare module identifiers. ECMAScript keys always
            // include their extension. Never bridge an unrelated save.
            let python = path.ends_with(".py");
            if family.replace(python).is_some_and(|last| last != python) {
                return;
            }
            let (name, entry) = if let Some(stem) = path.strip_suffix(".py") {
                if !identifier(stem) || stem == "__init__" {
                    return;
                }
                (stem, index(source))
            } else {
                (path, esm::index(path, source))
            };
            let Some(module) = entry else {
                return;
            };
            prior.retain(|key, _| key.contains('.') != python);
            if batch.insert(name.to_owned(), i).is_some() {
                return;
            }
            prior.insert(name.to_owned(), module);
        }
        if prior.len() > LIMIT {
            return;
        }
        self.0 = prior;
        for (path, module) in &self.0 {
            for Import {
                module: target,
                symbol,
                line,
                ..
            } in &module.imports
            {
                let Some(&slot) = batch.get(path).or_else(|| batch.get(target)) else {
                    continue;
                };
                let Some(exports) = self.0.get(target).and_then(|m| m.exports.as_ref()) else {
                    continue;
                };
                if path == target || exports.contains(symbol) {
                    continue;
                }
                let note = if path.contains('.') {
                    esm::reminder(path, target, symbol, *line)
                } else {
                    format!("Check the import on line {line} of {path}.py. A requested name has no direct top-level binding in the saved snapshot of {target}.py. Verify aliases, module resolution or dynamic exports before changing it. No code ran.")
                };
                if advise(&mut content[slot], note) {
                    return;
                }
            }
        }
        for (path, module) in &self.0 {
            for call in &module.calls.calls {
                let target = call.module.as_ref().unwrap_or(path);
                let Some(&slot) = batch.get(path).or_else(|| batch.get(target)) else {
                    continue;
                };
                let Some(provider) = self.0.get(target) else {
                    continue;
                };
                if let Some(note) = provider.calls.mismatch(call, path, target) {
                    if advise(&mut content[slot], note) {
                        return;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn receipt(id: &str, path: &str, src: &str) -> ContentBlock {
        ContentBlock::ToolResult {
            tool_use_id: id.to_owned(),
            content: json!({"file_path":path,"after_content":src,"success":true,
                "verified":true,"content_truncated":false})
            .to_string(),
            is_error: false,
        }
    }

    fn observations(
        modules: &mut Modules,
        content: Vec<ContentBlock>,
        ids: &[&str],
    ) -> Vec<String> {
        let mut feed = [LlmMessage {
            role: LlmRole::User,
            content,
        }];
        modules.review(
            &mut feed,
            &ids.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        );
        feed[0]
            .content
            .iter()
            .filter_map(|block| {
                let ContentBlock::ToolResult { content, .. } = block else {
                    return None;
                };
                serde_json::from_str::<Value>(content).unwrap()["output_review"]
                    .as_str()
                    .map(String::from)
            })
            .collect()
    }

    #[test]
    fn esm_review_uses_only_complete_saved_pairs_and_never_includes_imported_names() {
        let caller = || {
            receipt(
                "a",
                "src/cart.mjs",
                "// cart\nimport {private_token as get} from '../rates.mjs';",
            )
        };
        let wrong = || receipt("b", "rates.mjs", "export const tax=1;");
        let fixed = || receipt("c", "rates.mjs", "export const private_token=1;");
        let mut modules = Modules::default();
        let note = observations(&mut modules, vec![caller(), wrong()], &["b", "a"]);
        assert_eq!(note.len(), 1);
        assert!(note[0].contains("line 2 of src/cart.mjs") && !note[0].contains("private_token"));
        assert!(observations(&mut modules, vec![fixed()], &["c"]).is_empty());
        for middle in [
            receipt("x", "notes.md", "text"),
            receipt("x", "calc.py", "def price(): pass"),
            receipt("x", "rates.mjs", "export const rate=;"),
        ] {
            let mut modules = Modules::default();
            assert!(observations(&mut modules, vec![wrong()], &["b"]).is_empty());
            assert!(observations(&mut modules, vec![middle], &["x"]).is_empty());
            assert!(observations(&mut modules, vec![caller()], &["a"]).is_empty());
        }
        let mut batch = Modules::default();
        assert!(observations(
            &mut batch,
            vec![caller(), wrong(), fixed()],
            &["a", "b", "c"]
        )
        .is_empty());
        assert!(batch.0.is_empty());
        let mut cut = wrong();
        if let ContentBlock::ToolResult { content, .. } = &mut cut {
            *content = content.replace("\"content_truncated\":false", "\"content_truncated\":true");
        }
        assert!(observations(&mut batch, vec![caller(), cut], &["a", "b"]).is_empty());
        assert!(batch.0.is_empty());
    }

    #[test]
    fn a_broken_import_is_advisory_in_either_save_order_and_can_be_repaired() {
        let caller = || {
            receipt(
                "x",
                "main.py",
                "# comment\nfrom calc import (chosen as cost, private_token)",
            )
        };
        let wrong = || receipt("y", "calc.py", "def chosen(): pass");
        let good = || {
            receipt(
                "z",
                "calc.py",
                "from math import sin as chosen\nprivate_token = 42",
            )
        };
        for earlier in [true, false] {
            let mut modules = Modules::default();
            let (a, b) = if earlier {
                (caller(), wrong())
            } else {
                (wrong(), caller())
            };
            let (id, other) = if earlier { ("x", "y") } else { ("y", "x") };
            assert!(observations(&mut modules, vec![a], &[id]).is_empty());
            let notes = observations(&mut modules, vec![b], &[other]);
            assert_eq!(notes.len(), 1);
            assert!(notes[0].contains("line 2 of main.py") && !notes[0].contains("private_token"));
            assert!(observations(&mut modules, vec![good()], &["z"]).is_empty());
        }
        let mut batch = Modules::default();
        assert_eq!(
            observations(&mut batch, vec![caller(), wrong()], &["y", "x"]).len(),
            1
        );
        assert!(observations(&mut batch, vec![good(), caller()], &["z", "x"]).is_empty());
    }

    #[test]
    fn check_local_and_imported_positional_arguments_and_forget_corrected_calls() {
        let run = |m: &mut Modules, src: &str| {
            observations(m, vec![receipt("s", "sale.py", src)], &["s"])
        };
        let mut m = Modules::default();
        let src = "def fee(v: int, tax, adjustment: int = 0): return v + tax + adjustment\n\
                   def quote(n): return fee(n)";
        let notes = run(&mut m, src);
        assert_eq!(notes.len(), 1);
        assert!(notes[0].contains("line 2 of sale.py passes 1 positional argument."));
        assert!(notes[0].contains("line 1 of sale.py accepts 2 to 3"));
        assert!(!notes[0].contains("adjustment"));
        for args in ["n, 0", "n, 0, 1", "n, tax=0", "*n", "**n", "x for x in n"] {
            assert!(run(&mut m, &src.replace("fee(n)", &format!("fee({args})"))).is_empty());
        }
        let api = "def fee(v, tax=1): return v + tax";
        let client = "from calc import fee as net\ndef total(v): return net(v, 1, 2)";
        let mut m = Modules::default();
        assert!(run(&mut m, client).is_empty());
        let n = observations(&mut m, vec![receipt("p", "calc.py", api)], &["p"]);
        assert_eq!(n.len(), 1);
        assert!(n[0].contains("line 2 of sale.py passes 3 positional arguments"));
        assert!(n[0].contains("line 1 of calc.py accepts 1 to 2"));
        assert!(run(&mut m, &client.replace("net(v, 1, 2)", "net(v)")).is_empty());
    }

    #[test]
    fn avoid_shadowing_overloads_variadics_keyword_only_and_dynamic_signatures() {
        let run = |src: &str| {
            observations(
                &mut Modules::default(),
                vec![receipt("p", "lib.py", src)],
                &["p"],
            )
        };
        for src in [
            "def check(a): pass\ndef use(check): return check()",
            "def check(a): pass\ndef use():\n    check = str\n    return check()",
            "def check(a): pass\ndef check(): pass\ndef use(): return check(1, 2)",
            "def check(a): pass\ndef use(): return obj.check()",
            "def check(*a): pass\ndef use(): return check(1, 2)",
            "def check(*a: int): pass\ndef use(): return check(1, 2)",
            "def check(a, *, b): pass\ndef use(): return check()",
            "def check(a, **kw): pass\ndef use(): return check()",
            "@decorator\ndef check(a): pass\ndef use(): return check()",
            "from helpers import *\ndef check(a): pass\ndef use(): return check()",
            "def check(a): pass\ndef use(): return 'check()'",
            "def check(a): pass\ndef use(): return check(a=1)",
        ] {
            assert!(run(src).is_empty(), "{src}");
        }
        let n = run("def check(a, /, b=3): pass\ndef use(): return check()");
        assert_eq!(n.len(), 1);
        assert!(n[0].contains("accepts 1 to 2"));
    }

    #[test]
    fn decline_incomplete_or_ambiguous_module_evidence() {
        let caller = || receipt("x", "main.py", "from calc import cost");
        let library = |src| receipt("y", "calc.py", src);
        let mut m = Modules::default();
        for src in [
            "from support import *",
            "def __getattr__(key): return 1",
            "if enabled:\n    def cost(): return 1",
            "def cost(:",
            "import math as cost",
        ] {
            assert!(observations(&mut m, vec![caller(), library(src)], &["x", "y"]).is_empty());
        }
        assert!(observations(&mut m, vec![caller(), library("")], &["x", "wrong"]).is_empty());
        assert!(m.0.is_empty());
        assert!(observations(&mut m, vec![caller(), library("")], &["x", "x"]).is_empty());
        assert!(observations(
            &mut m,
            vec![caller(), receipt("y", "sub/calc.py", "")],
            &["x", "y"]
        )
        .is_empty());
        assert!(m.0.is_empty());
        let mut fake = library("pass");
        if let ContentBlock::ToolResult { content, .. } = &mut fake {
            *content = content.replace("\"verified\":true", "\"verified\":false");
        }
        assert!(observations(&mut m, vec![caller(), fake], &["x", "y"]).is_empty());
        assert!(m.0.is_empty());
        assert!(index(&"x".repeat(33000)).is_none());
    }
}
