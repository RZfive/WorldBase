//! Narrow evidence of an unimplemented, unambiguous file target.
use super::{functions, parse_file, LanguageId, ParsedFile, Path, LIMIT};

// For other languages require exactly one exported free function, with an
// entire body that explicitly says it is unimplemented. A validation error,
// a nested unfinished branch or an ordinary panic is insufficient.
fn exported_placeholder(file: &ParsedFile) -> Option<bool> {
    use std::sync::LazyLock;
    use LanguageId::*;
    static JS: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
            r#"^\{\s*throw\s+new\s+Error\s*\(\s*["']"#,
            r#"(?i:to[ ]?do|not implemented(?: yet)?\.?)["']\s*\)\s*;?\s*\}$"#
        ))
        .unwrap()
    });
    static GO: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"^\{\s*panic\s*\(\s*"(?i:todo|not implemented(?: yet)?\.?)"\s*\)\s*;?\s*\}$"#,
        )
        .unwrap()
    });
    static RUST: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^\{\s*(?:todo|unimplemented)!\s*\(\s*\)\s*;?\s*\}$").unwrap()
    });

    let root = file.tree.root_node();
    let mut c = root.walk();
    let mut body = None;
    for node in root.named_children(&mut c) {
        let function = match (file.language, node.kind()) {
            (_, "comment" | "line_comment" | "block_comment")
            | (JavaScript | TypeScript | Tsx, "import_statement")
            | (Go, "package_clause" | "import_declaration")
            | (Rust, "use_declaration") => continue,
            (JavaScript | TypeScript | Tsx, "export_statement") => {
                let f = node.child_by_field_name("declaration")?;
                if f.kind() != "function_declaration" {
                    return None;
                }
                f
            }
            (Go, "function_declaration") => {
                let name = file
                    .source
                    .get(node.child_by_field_name("name")?.byte_range())?;
                if !name.starts_with(char::is_uppercase) {
                    return None;
                }
                node
            }
            (Rust, "function_item") => {
                let visibility = node.named_child(0)?;
                if visibility.kind() != "visibility_modifier"
                    || file.source.get(visibility.byte_range())? != "pub"
                {
                    return None;
                }
                node
            }
            _ => return None,
        };
        if body.is_some() || function.child_by_field_name("name").is_none() {
            return None;
        }
        body = file
            .source
            .get(function.child_by_field_name("body")?.byte_range());
    }
    match file.language {
        JavaScript | TypeScript | Tsx => Some(JS.is_match(body?)),
        Go => Some(GO.is_match(body?)),
        Rust => Some(RUST.is_match(body?)),
        _ => None,
    }
}

// Strong evidence for a missing edit requires an entire small module with
// one direct, undecorated public function. Omit classes, rebindings, other
// executable statements and files whose declarations may be conditional.
pub(in super::super) fn single_placeholder(path: &str, source: &str) -> Option<bool> {
    if source.len() > LIMIT {
        return None;
    }
    let file = parse_file(Path::new(path), source).ok()?;
    if file.has_syntax_errors() {
        return None;
    }
    if file.language != LanguageId::Python {
        return exported_placeholder(&file);
    }
    let root = file.tree.root_node();
    let mut c = root.walk();
    let mut seen = false;
    for node in root.named_children(&mut c) {
        match node.kind() {
            "comment" | "import_statement" | "import_from_statement" => {}
            "expression_statement" if node.named_child(0)?.kind() == "string" => {}
            "function_definition" if !seen => seen = true,
            _ => return None,
        }
    }
    let functions = functions(&file)?;
    let item = functions.values().next()?;
    Some(item.stub)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clear_standalone_stubs_across_languages() {
        for (path, code) in [
            ("work.js", "export function scan(xs){ throw new Error('not implemented'); }"),
            ("work.ts", "import {item} from './lib';\nexport function scan(xs: string): string {throw new Error(\"TODO\")}"),
            ("work.jsx", "export default function List(){ throw new Error('Not implemented yet.'); }"),
            ("work.go", "package work\nfunc Scan(xs string) string { panic(\"not implemented\") }"),
            ("work.rs", "pub fn scan(xs: &str) -> usize { todo!() }"),
            ("work.rs", "pub fn scan() { unimplemented!(); }"),
        ] {
            assert_eq!(single_placeholder(path, code), Some(true), "{code}");
        }
        for (path, code) in [
            (
                "work.js",
                "export function scan(){ throw new Error('Invalid input'); }",
            ),
            (
                "work.js",
                "export function scan(){ if (!input) throw new Error('not implemented'); }",
            ),
            ("work.ts", "export function scan(){ return 'todo'; }"),
            (
                "work.js",
                "export function scan(){ throw new Error('TODO') } export function keep(){}",
            ),
            ("work.ts", "function scan(){throw new Error('TODO')}"),
            (
                "work.go",
                "package work\nfunc scan(){panic(\"not implemented\")}",
            ),
            (
                "work.go",
                "package work\nfunc Scan(){panic(\"invalid argument\")}",
            ),
            ("work.rs", "pub fn scan() { println!(\"done\"); todo!() }"),
            ("work.rs", "#[cfg(test)] pub fn scan() { todo!() }"),
            ("work.rs", "pub fn scan() -> usize { 5 }"),
            ("work.rs", "fn scan(){unimplemented!()}"),
            ("work.rs", "pub fn scan() { /* todo!() */ }"),
        ] {
            assert_ne!(single_placeholder(path, code), Some(true), "{code}");
        }
    }

    #[test]
    fn require_a_plain_standalone_unimplemented_function() {
        for source in [
            "def map_row(x): pass",
            "import os\ndef f(): ...",
            "def cost():\n    'guide'\n    raise NotImplementedError()",
        ] {
            assert_eq!(single_placeholder("service.py", source), Some(true));
        }
        for source in [
            "def cost(): return None",
            "def cost(): print(1)\n",
            "def cost(): pass\ncost = other\n",
            "def a(): pass\ndef b(): pass",
            "class API:\n    def save(self): pass",
            "@override\ndef costs(): pass",
            "async def read(): await update()",
            "if ready:\n    def costs(): pass",
            "def broken(",
            "# def cost(): pass",
        ] {
            assert_ne!(single_placeholder("a.py", source), Some(true), "{source}");
        }
        assert_eq!(single_placeholder("a.txt", "def f(): pass"), None);
    }
}
