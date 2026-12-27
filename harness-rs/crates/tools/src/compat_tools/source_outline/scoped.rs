//! An explicit symbol narrows an edit. Never fall back to file-wide or
//! typography-normalized matching on a miss in that declaration.
use super::{requested, resolve, MAX_SOURCE};
use crate::edit_match::{adapt_newlines, EditOutcome};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::path::Path;
use tokio::io::AsyncReadExt;

async fn snapshot(path: &Path) -> Result<String> {
    let mut source = String::new();
    tokio::fs::File::open(path)
        .await?
        .take(MAX_SOURCE + 1)
        .read_to_string(&mut source)
        .await?;
    ensure!(
        source.len() as u64 <= MAX_SOURCE,
        "A scoped edit requires a source file up to 256 KiB."
    );
    Ok(source)
}

pub(in crate::compat_tools) async fn prepare(
    path: &Path,
    input: &Value,
    old: String,
    new: String,
) -> Result<(String, EditOutcome)> {
    ensure!(
        input
            .get("replace_all")
            .is_none_or(|v| v.as_bool() == Some(false)),
        "Use symbol for one exact replacement. Omit replace_all."
    );
    let before = tokio::fs::metadata(path).await?;
    ensure!(before.is_file(), "Expected a regular source file.");
    let name = requested(input, path, before.len())?.context("Missing symbol.")?;
    let source = snapshot(path).await?;
    let parse_path = path.to_owned();
    let (source, updated) = tokio::task::spawn_blocking(move || -> Result<_> {
        let next = apply(&parse_path, &source, &name, &old, &new)?;
        Ok((source, next))
    })
    .await??;
    ensure!(
        snapshot(path).await? == source,
        "File changed during scoped edit. Re-read it."
    );
    Ok((
        source,
        EditOutcome {
            updated,
            replacements: 1,
        },
    ))
}

fn apply(path: &Path, source: &str, name: &str, old: &str, new: &str) -> Result<String> {
    ensure!(!old.is_empty(), "old_string must not be empty.");
    let mut span = resolve(path, source.as_bytes(), name)?.bytes;
    // Indentation on the first line belongs to this declaration only when
    // there is no other code on its left. Do not widen a one-line method
    // to its class, a sibling declaration or a trailing statement.
    let line = source[..span.start].rfind('\n').map_or(0, |p| p + 1);
    if source[line..span.start]
        .bytes()
        .all(|b| b == b' ' || b == b'\t')
    {
        span.start = line;
    }
    let body = &source[span.clone()];
    let needle = if !old.contains('\r') && old.contains('\n') && source.contains("\r\n") {
        // Reads use LF even for CRLF files. Do not reinterpret a mixed-EOL file.
        if source
            .split_inclusive('\n')
            .all(|line| !line.ends_with('\n') || line.ends_with("\r\n"))
        {
            old.replace('\n', "\r\n")
        } else {
            old.to_owned()
        }
    } else {
        old.to_owned()
    };
    let at = body.find(&needle).context(
        "old_string not found inside symbol. Re-read the declaration and use exact text.",
    )?;
    // str::matches skips overlapping matches, which are ambiguous too.
    let next = at + needle.chars().next().unwrap().len_utf8();
    ensure!(
        !body[next..].contains(&needle),
        "old_string is not unique inside symbol. Add context."
    );
    let replacement = adapt_newlines(new, source);
    ensure!(
        replacement != needle,
        "Replacement is unchanged after newline conversion."
    );
    let start = span.start + at;
    let mut output = source.to_owned();
    output.replace_range(start..start + needle.len(), &replacement);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qualified_edits_do_not_touch_adjacent_declarations_on_the_same_line() -> Result<()> {
        let src =
            "class A { int x(){return 0;} int y(){return 0;} } class B { int x(){return 0;} }";
        let path = Path::new("X.java");
        let fixed = apply(path, src, "A.y", "return 0", "return 7")?;
        assert_eq!(fixed, src.replace("y(){return 0", "y(){return 7"));
        assert!(apply(path, src, "A.x", "} int y", "oops").is_err());
        assert!(apply(path, src, "x", "return 0", "oops").is_err());
        assert!(apply(path, src, "B.x", "int y", "oops").is_err());
        assert!(apply(path, src, "C.x", "return 0", "oops").is_err());
        Ok(())
    }

    #[test]
    fn decorators_indent_line_endings_and_non_ascii_bounds_round_trip() -> Result<()> {
        let src="# 记录\r\nclass 甲:\r\n    @staticmethod\r\n    def 编号():\r\n        return 4\r\n\r\nother = 4\r\n";
        let path = Path::new("orders.py");
        let next = apply(
            path,
            src,
            "甲.编号",
            "    @staticmethod\n    def 编号():",
            "    @classmethod\n    def 编号(cls):",
        )?;
        assert_eq!(
            next,
            src.replace("staticmethod", "classmethod")
                .replace("编号()", "编号(cls)")
        );
        assert!(apply(path, src, "甲.编号", "other = 4", "other = 9").is_err());
        assert!(apply(path, src, "甲.编号", "@staticmethod\n", "@staticmethod\r\n").is_err());
        Ok(())
    }

    #[test]
    fn no_scope_widening_on_overlaps_normalized_typography_or_invalid_source() {
        let path = Path::new("x.py");
        for (src, old) in [
            ("def f(): return 'aaa'", "aa"),
            ("def f(): return '哈哈哈'", "哈哈"),
            ("def f(): return '“text”'", "\"text\""),
            ("def f(): return 2 + 2", "2"),
            ("def f(): return (", "return"),
            ("def f(): pass\ndef f(): return 0", "pass"),
        ] {
            assert!(apply(path, src, "f", old, "new").is_err());
        }
    }

    #[test]
    fn declaration_byte_scope_also_works_for_arrow_functions_impls_and_receivers() -> Result<()> {
        for (p,src,name,old) in [
            ("a.ts","export const f = () => 4; const g = () => 4;", "f","4"),
            ("a.js","class B { x(){return 4;} } class A { x(){return 4;} }","B.x","4"),
            ("a.rs","struct A; impl A { fn f(&self) -> i32 { 4 } } fn other() -> i32 { 4 }","A.f","4"),
            ("a.go","package x\ntype A struct{}\nfunc (a *A) Value() int { return 4 }\nfunc Value() int { return 4 }\n","A.Value","4")
        ] {
            let next=apply(Path::new(p),src,name,old,"7")?;
            assert_eq!(next,src.replacen(old,"7",1),"{p}");
        }
        Ok(())
    }
}
