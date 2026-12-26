//! Compare direct calls to simple Python definitions. Never load modules.
//! Unknown bindings and any use that could shadow the name suppress the
//! observation. Dynamic dispatch, keywords and variadic calls are out of scope.
use super::{identifier, Import};
use std::collections::BTreeMap;
use worldbase_coding::smart_editor::ParsedFile;

#[derive(Default)]
pub(super) struct Index {
    signatures: BTreeMap<String, Signature>,
    pub(super) calls: Vec<Call>,
}

struct Signature {
    line: usize,
    min: usize,
    max: usize,
}

pub(super) struct Call {
    pub(super) module: Option<String>,
    symbol: String,
    line: usize,
    count: usize,
}

impl Index {
    pub(super) fn build(file: &ParsedFile, imports: &[Import]) -> Option<Self> {
        let root = file.tree.root_node();
        let mut signatures = BTreeMap::new();
        let mut cursor = root.walk();
        for node in root.named_children(&mut cursor) {
            if node.kind() != "function_definition" {
                continue;
            }
            let name = file
                .source
                .get(node.child_by_field_name("name")?.byte_range())?;
            let params = node.child_by_field_name("parameters")?;
            let mut fixed = true;
            let (mut min, mut max) = (0, 0);
            let mut p = params.walk();
            for param in params.named_children(&mut p) {
                match param.kind() {
                    "identifier" => min += 1,
                    "typed_parameter" if param.named_child(0)?.kind() == "identifier" => min += 1,
                    "default_parameter" | "typed_default_parameter" => {}
                    "comment" | "positional_separator" => continue,
                    _ => {
                        fixed = false;
                        break;
                    }
                }
                max += 1;
            }
            if fixed && identifier(name) {
                signatures.insert(
                    name,
                    Signature {
                        line: node.start_position().row + 1,
                        min,
                        max,
                    },
                );
            }
        }

        // Count all non-call occurrences, including nested declarations, loop
        // targets and assignments. Only the binding itself may remain.
        let mut bindings: BTreeMap<_, usize> = signatures
            .keys()
            .copied()
            .chain(imports.iter().map(|item| item.local.as_str()))
            .map(|key| (key, 0))
            .collect();
        if bindings.is_empty() {
            return None;
        }
        let mut stack = vec![root];
        let mut left = 8192usize;
        let mut uses = Vec::new();
        while let Some(node) = stack.pop() {
            left = left.checked_sub(1)?;
            if node.kind() != "identifier" {
                let mut cursor = node.walk();
                stack.extend(node.named_children(&mut cursor));
                continue;
            }
            let name = file.source.get(node.byte_range())?;
            let Some(mentions) = bindings.get_mut(name) else {
                continue;
            };
            let parent = node.parent()?;
            if parent.kind() != "call" || parent.child_by_field_name("function") != Some(node) {
                *mentions += 1;
                continue;
            }
            let args = parent.child_by_field_name("arguments")?;
            if args.kind() != "argument_list" {
                continue;
            }
            let mut cursor = args.walk();
            let mut count = Some(0);
            for arg in args.named_children(&mut cursor) {
                match arg.kind() {
                    "dictionary_splat" | "list_splat" | "keyword_argument" => {
                        count = None;
                        break;
                    }
                    "comment" => {}
                    _ => count = count.map(|n| n + 1),
                }
            }
            if let Some(count) = count {
                if uses.len() >= 128 {
                    return None;
                }
                uses.push((node.start_position().row + 1, name, count));
            }
        }
        let mut index = Self::default();
        for (name, signature) in signatures {
            if bindings[name] == 1 {
                index.signatures.insert(name.to_owned(), signature);
            }
        }
        uses.sort_unstable();
        for (line, name, count) in uses {
            if bindings[name] != 1 {
                continue;
            }
            let imported = imports.iter().find(|item| item.local == name);
            index.calls.push(Call {
                module: imported.map(|i| i.module.clone()),
                symbol: imported.map_or_else(|| name.to_owned(), |i| i.symbol.clone()),
                line,
                count,
            });
        }
        Some(index)
    }

    pub(super) fn mismatch(&self, call: &Call, caller: &str, provider: &str) -> Option<String> {
        let sig = self.signatures.get(&call.symbol)?;
        if (sig.min..=sig.max).contains(&call.count) {
            return None;
        }
        let accepts = if sig.min == sig.max {
            sig.min.to_string()
        } else {
            format!("{} to {}", sig.min, sig.max)
        };
        let plural = if call.count == 1 { "" } else { "s" };
        Some(format!(
            "The call at line {} of {caller}.py passes {} positional argument{plural}. The function at line {} of {provider}.py accepts {accepts}. Check the binding and the public API. Correct the mismatch if applicable. No code ran.",
            call.line, call.count, sig.line
        ))
    }
}
