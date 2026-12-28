//! Distinguish references to a credential in source code from its literal value.
//! Never exempt a whole file, line, code block or tool response.

use regex::{Captures, Regex};
use std::sync::LazyLock;

static EXPRESSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)^
        (?:
            (?:[a-zA-Z_$][\w$]*(?:\??\.|::))*[a-zA-Z_$][\w$]*!?\(  # calls
          | (?:process\.env\.|import\.meta\.env\.|os\.environ\[|std::env::)
          | \$\{[A-Za-z_]\w*\}
          | (?:await|new|typeof|if)\s+[\w$]
        )",
    )
    .unwrap()
});

static TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)^
        (?:
            (?:string|String|str|number|boolean|bool|unknown|any|void)(?:\[\])?(?:$|[\s,;})|])
          | (?:Option|Arc|Vec|Result|Promise)<
        )",
    )
    .unwrap()
});

fn follows_keyword(prefix: &str, keyword: &str) -> bool {
    prefix
        .strip_suffix(keyword)
        .is_some_and(|s| !s.ends_with(|ch: char| ch.is_ascii_alphanumeric() || ch == '_'))
}

// Tools inspecting damaged files sometimes print a count for a WorldBase
// marker alongside the line/length counts. A lone assignment (including
// WB_TOKEN=...) still needs protection. Never whitelist the rest of the line.
fn alias_diagnostic(name: &str, before: &str, value: &str, tail: &str) -> bool {
    if !name
        .strip_prefix("WB_")
        .is_some_and(|field| super::FIELDS.contains(&field))
    {
        return false;
    }
    if value.starts_with('…')
        && before.ends_with(['"', '\'', '‘', '“'])
        && (value.ends_with(['’', '”']) || tail.starts_with(['"', '\'']))
    {
        return true;
    }
    if value.len() > 2 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let prefix = before.trim_end_matches([' ', '\t']);
    if prefix.is_empty() || prefix.ends_with('\n') || follows_keyword(prefix, "export") {
        return false;
    }
    static PREVIOUS_COUNT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[a-zA-Z_]+[:=][ \t]*[0-9]+$").unwrap());
    static NEXT_COUNT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[ \t]+[a-zA-Z_]+[ \t:=]+[0-9]+\b").unwrap());
    PREVIOUS_COUNT.is_match(prefix) || NEXT_COUNT.is_match(tail)
}

/// Resume scanning after the separator, so operands (including call arguments,
/// paths and nested objects) are still checked for contacts and credentials.
pub(super) fn skip_assignment(text: &str, c: &Captures<'_>) -> Option<usize> {
    let name = c.name("name")?;
    let sep = c.name("sep")?;
    // Bound context inspection on large or minified source lines.
    let start = text[..name.start()]
        .char_indices()
        .rev()
        .nth(127)
        .map_or(0, |(i, _)| i);
    let before = &text[start..name.start()];
    let after = &text[sep.end()..];
    let colon = sep.as_str() == ":";
    let resume = Some(sep.end());
    if before.ends_with(['?', '&'])
        || c.name("scheme").is_some()
        || (colon && name.as_str().eq_ignore_ascii_case("authorization"))
    {
        return None;
    }

    // The quote after a log label closes the label. Treating it as the
    // opening quote of a secret would consume the next argument as well.
    if colon
        && name.end() == sep.start()
        && [('"', "\","), ('\'', "',")].iter().any(|(quote, end)| {
            after.starts_with(end)
                && before.rsplit_once(*quote).is_some_and(|(call, label)| {
                    call.trim_end().ends_with('(') && !label.contains('\n')
                })
        })
    {
        return resume;
    }
    let bare = c.name("bare")?; // Quoted literals and CLI flags stay protected.
    let rhs = &text[bare.start()..];
    // A closing JSON key quote is not evidence of a quoted value.
    let prefix = before.trim_end_matches(['"', '\'']).trim_end();
    let declaration = ["const", "let", "var", "pub"]
        .iter()
        .any(|k| follows_keyword(prefix, k));
    let in_code = declaration || prefix.ends_with(['{', '(', ',', '.']);
    match sep.as_str() {
        "=" if after.starts_with(['=', '>']) => {
            // A dotenv value can itself begin with '=' or '>'.
            if name.end() == sep.start()
                && !in_code
                && (follows_keyword(prefix, "export")
                    || !name.as_str().contains(|ch: char| ch.is_ascii_lowercase()))
            {
                return None;
            }
            return resume;
        }
        ":" if after.starts_with(':') => return resume,
        "是" if after.starts_with('否') => return resume,
        // "仓库 sample-gateway-token 是一个 Go 网关" describes a named
        // project. Only the standalone classifier is syntax. Quoted values,
        // assignments and any following credentials are still scanned.
        "是" | "为"
            if c.name("token").is_some()
                && name.as_str().contains(['-', '_'])
                && ["仓库", "项目", "工程"]
                    .iter()
                    .any(|word| before.trim_end().ends_with(word))
                && matches!(bare.as_str(), "一个" | "一套" | "一款" | "一项")
                && text[bare.end()..].starts_with([' ', '\t']) =>
        {
            return resume;
        }
        "=" | ":" => {}
        _ => return None,
    }

    // Shell environment dumps use PWD and OLDPWD for directories.
    let env = before.strip_suffix("OLD").unwrap_or(before);
    if name.as_str() == "PWD"
        && !colon
        && (env.is_empty() || env.ends_with(char::is_whitespace))
        && (rhs.starts_with('/') || rhs.get(1..3).is_some_and(|s| matches!(s, ":\\" | ":/")))
    {
        return resume;
    }

    let value = bare.as_str().trim_end_matches([')', ']']);
    if alias_diagnostic(name.as_str(), before, bare.as_str(), &text[bare.end()..])
        || rhs.starts_with("$(")
        || (matches!(value, "%s" | "%d" | "%f")
            && before
                .rsplit('\n')
                .next()
                .is_some_and(|line| line.contains("printf ")))
    {
        return resume;
    }
    if colon && TYPE.is_match(rhs) {
        return resume;
    }
    // A space after '=' or ':' alone is also common in configs and prose.
    // In particular, preserve the protection of passwords with parentheses,
    // dot-separated tokens and unquoted config values.
    if !(in_code || (colon && text[bare.end()..].starts_with([',', ';', '}']))) {
        return None;
    }
    if matches!(
        value,
        "null" | "undefined" | "None" | "true" | "false" | "nil" | "{" | "["
    ) || EXPRESSION.is_match(rhs)
        || value == name.as_str()
        || value.rsplit_once('.').is_some_and(|(owner, member)| {
            member == name.as_str()
                && owner.trim_end_matches('?').split('.').all(|part| {
                    part.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                })
        })
    {
        return resume;
    }
    None
}

// Bound ambiguous echoes without limiting matches for distinctive credentials.
// A short password is still hidden when it is the complete value or is quoted.
pub(super) fn literal_boundary(text: &str, start: usize, end: usize) -> bool {
    let value = &text[start..end];
    let left = &text[..start];
    let right = &text[end..];
    if (value.len() <= 3 && value.bytes().all(|b| b"=!:<>.{}[]()|&+-*/%".contains(&b)))
        || (value.len() <= 2 && value.bytes().all(|b| b.is_ascii_digit()))
        || matches!(value, "%s" | "%d" | "%f")
    {
        return (left.trim().is_empty() && right.trim().is_empty())
            || (left.ends_with(['"', '\'', '`']) && right.starts_with(['"', '\'', '`']));
    }
    if value.len() < 6 || TYPE.is_match(value) || value.bytes().all(|b| b.is_ascii_digit()) {
        let word = |ch: char| ch.is_ascii_alphanumeric();
        return !left.ends_with(word) && !right.starts_with(word);
    }
    true
}
