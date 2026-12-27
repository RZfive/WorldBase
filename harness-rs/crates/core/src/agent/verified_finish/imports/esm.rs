//! Compare only explicit relative ECMAScript imports with recently saved,
//! unambiguous module exports. Never run a resolver or load a dependency.
use super::{parse_file, BTreeSet, Import, Module, Path};
use worldbase_coding::smart_editor::ParsedFile;

fn typed(path: &str) -> Option<bool> {
    if path.len() > 180
        || path.ends_with(".d.ts")
        || path.ends_with(".d.mts")
        || path.split('/').count() > 10
        || path.split('/').any(|p| {
            p.is_empty()
                || p.starts_with('.')
                || p == "node_modules"
                || !p
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_$.".contains(&b))
        })
    {
        return None;
    }
    match path.rsplit_once('.')?.1 {
        "mjs" | "js" | "jsx" => Some(false),
        "ts" | "tsx" | "mts" => Some(true),
        _ => None,
    }
}

fn target(path: &str, literal: &str) -> Option<String> {
    let spec = literal
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
        .or_else(|| literal.strip_prefix('"').and_then(|s| s.strip_suffix('"')))?;
    if (!spec.starts_with("./") && !spec.starts_with("../"))
        || spec.ends_with("/.")
        || spec.ends_with("/..")
    {
        return None;
    }
    let mut parts = path.split('/').collect::<Vec<_>>();
    parts.pop()?;
    for part in spec.split('/') {
        match part {
            "." => continue,
            "" => return None,
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    let resolved = parts.join("/");
    if typed(path)? != typed(&resolved)? || resolved == path {
        return None;
    }
    Some(resolved)
}

fn name(text: &str) -> Option<String> {
    (!text.is_empty()
        && text.len() <= 96
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_$".contains(&b)))
    .then(|| text.to_owned())
}

fn exports(file: &ParsedFile, path: &str) -> Option<BTreeSet<String>> {
    let root = file.tree.root_node();
    let source = &file.source;
    if source.contains("module.exports") || source.contains("exports.") {
        return None;
    }
    let mut cursor = root.walk();
    let mut names = BTreeSet::new();
    let mut explicit = false;
    for node in root
        .named_children(&mut cursor)
        .filter(|n| n.kind() == "export_statement")
    {
        explicit = true;
        // A barrel may forward names from another module, including a wildcard.
        if node.child_by_field_name("source").is_some() {
            return None;
        }
        let mut flags = node.walk();
        if node.children(&mut flags).any(|n| n.kind() == "default") {
            names.insert("default".into());
        } else if let Some(decl) = node.child_by_field_name("declaration") {
            match decl.kind() {
                "function_declaration" | "generator_function_declaration" | "class_declaration" => {
                    names.insert(name(
                        source.get(decl.child_by_field_name("name")?.byte_range())?,
                    )?);
                }
                "lexical_declaration" | "variable_declaration" => {
                    let mut vars = decl.walk();
                    for var in decl
                        .named_children(&mut vars)
                        .filter(|n| n.kind() != "comment")
                    {
                        let id = var.child_by_field_name("name")?;
                        if id.kind() != "identifier" {
                            return None;
                        }
                        names.insert(name(source.get(id.byte_range())?)?);
                    }
                }
                _ => return None,
            }
        } else {
            let mut children = node.walk();
            let clause = node
                .named_children(&mut children)
                .find(|n| n.kind() == "export_clause")?;
            let mut cursor = clause.walk();
            for spec in clause
                .named_children(&mut cursor)
                .filter(|n| n.kind() != "comment")
            {
                let id = spec
                    .child_by_field_name("alias")
                    .or_else(|| spec.child_by_field_name("name"))?;
                names.insert(name(source.get(id.byte_range())?)?);
            }
        }
        if names.len() > 128 {
            return None;
        }
    }
    // A JS file without any ESM syntax might supply CommonJS named exports.
    (explicit || path.ends_with(".mjs")).then_some(names)
}

pub(super) fn index(path: &str, source: &str) -> Option<Module> {
    typed(path)?;
    if source.len() > 32_768 {
        return None;
    }
    let file = parse_file(Path::new(path), source).ok()?;
    if file.has_syntax_errors() {
        return None;
    }
    let root = file.tree.root_node();
    let mut cursor = root.walk();
    let mut imports = vec![];
    for node in root
        .named_children(&mut cursor)
        .filter(|n| n.kind() == "import_statement")
    {
        let mut children = node.walk();
        if node.children(&mut children).any(|n| n.kind() == "type") {
            continue;
        }
        let literal = source.get(node.child_by_field_name("source")?.byte_range())?;
        let Some(origin) = target(path, literal) else {
            continue;
        };
        let mut cursor = node.walk();
        let Some(clause) = node
            .named_children(&mut cursor)
            .find(|n| n.kind() == "import_clause")
        else {
            continue;
        };
        let mut parts = clause.walk();
        let mut push = |symbol: String, line: usize| {
            if imports.len() >= 64 {
                return None;
            }
            imports.push(Import {
                module: origin.clone(),
                symbol,
                line,
                local: String::new(),
            });
            Some(())
        };
        for part in clause.named_children(&mut parts) {
            match part.kind() {
                "identifier" => push("default".into(), part.start_position().row + 1)?,
                "named_imports" => {
                    let mut specs = part.walk();
                    for spec in part
                        .named_children(&mut specs)
                        .filter(|n| n.kind() == "import_specifier")
                    {
                        if spec.child(0).is_some_and(|n| n.kind() == "type") {
                            continue;
                        }
                        let id = spec.child_by_field_name("name")?;
                        let Some(symbol) = name(source.get(id.byte_range())?) else {
                            continue;
                        };
                        push(symbol, id.start_position().row + 1)?;
                    }
                }
                _ => {}
            }
        }
    }
    Some(Module {
        exports: exports(&file, path),
        imports,
        calls: Default::default(),
    })
}

pub(super) fn reminder(path: &str, target: &str, symbol: &str, line: usize) -> String {
    let kind = if symbol == "default" {
        "a default export"
    } else {
        "a named export"
    };
    format!("Check the import on line {line} of {path}. It requests {kind} that is absent from the saved snapshot of {target}. Check named vs default exports, aliases and your module resolution before changing it. No code ran.")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn missing(path: &str, consumer: &str, provider: &str, body: &str) -> Vec<(String, usize)> {
        let from = index(path, consumer).unwrap();
        let to = index(provider, body).unwrap();
        from.imports
            .into_iter()
            .filter(|req| {
                req.module == provider
                    && to
                        .exports
                        .as_ref()
                        .is_some_and(|names| !names.contains(&req.symbol))
            })
            .map(|req| (req.symbol, req.line))
            .collect()
    }

    #[test]
    fn tracks_default_named_local_exports_and_aliases_without_exporting_local_names() {
        let imports = "import base, {\n  sum as plus,\n  paid,\n  price,\n  Ledger,\n  bill,\n  code,\n  taxes,\n  rate\n} from '../lib/rates.mjs'";
        let exports = "const rate=1; export {rate as price}; export default function bill(){}; export function sum(){}; export class Ledger{}; export const paid=0,code='USD'; export function* taxes(){}";
        assert_eq!(
            missing("views/app.mjs", imports, "lib/rates.mjs", exports),
            [("bill".into(), 6), ("rate".into(), 9)]
        );
        let path = "view.js";
        let spec = "import {default as pay, foo} from './api.js'";
        for provider in [
            "export default 1;export const foo=3",
            "const v=1;export {v as default,v as foo}",
            "export default class {};export var foo=3",
        ] {
            assert!(
                missing(path, spec, "api.js", provider).is_empty(),
                "{provider}"
            );
        }
        assert_eq!(
            missing(path, spec, "api.js", "export const foo = 1"),
            [("default".into(), 1)]
        );
    }

    #[test]
    fn typed_values_have_explicit_paths_and_type_only_imports_are_not_runtime_requests() {
        for extension in ["ts", "tsx", "mts"] {
            let app = format!("entry.{extension}");
            let api = format!("lib/api.{extension}");
            let consumer=format!("import type {{Type}} from './{api}';\nimport {{type Key, cost as get}} from './{api}';");
            assert_eq!(
                missing(&app, &consumer, &api, "export const fee:number=3;"),
                [("cost".into(), 2)]
            );
            assert!(missing(&app, &consumer, &api, "export const cost:number=3;").is_empty());
        }
    }

    #[test]
    fn declines_uncertain_providers_namespaces_aliases_and_paths_without_a_direct_pair() {
        assert!(missing(
            "a.mjs",
            "import {fee} from './lib.mjs'",
            "lib.mjs",
            "module.exports={fee:1}"
        )
        .is_empty());
        for body in [
            "export * from './tax.js'",
            "export {net} from './tax.js'",
            "module.exports={fee:1}",
            "export const {fee}=values;",
            "const fee=4;",
            "// export const foo=1",
        ] {
            assert!(
                missing("a.js", "import {fee} from './lib.js'", "lib.js", body).is_empty(),
                "{body}"
            );
        }
        for statement in [
            "import {fee} from 'lib.js'",
            "import {fee} from '../lib.js'",
            "import {fee} from './lib'",
            "import {fee} from './lib.js?loader'",
            "import {fee} from '@/lib.js'",
            "import * as ns from './lib.js'",
            "import './lib.js'",
            "const value=import('./lib.js')",
            "const fee=require('./lib.js')",
            "const label=\"import {fee} from './lib.js'\"",
        ] {
            assert!(
                missing("a.js", statement, "lib.js", "export const tax=1").is_empty(),
                "{statement}"
            );
        }
        for path in [
            "../api.js",
            "/root/lib.js",
            "node_modules/x/a.js",
            "bar.d.ts",
            "lib.cts",
            "lib.cjs",
            "a\\b.mjs",
            "a\nb.js",
            "./api.js",
        ] {
            assert!(index(path, "export const price=2").is_none(), "{path}");
        }
        assert!(index("lib.mjs", "export const =;").is_none());
        assert!(index("lib.js", &" ".repeat(32769)).is_none());
        assert!(index("lib.js", &"import {foo} from './dep.js';".repeat(65)).is_none());
    }
}
