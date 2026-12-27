//! Look for two methods which split the same helper's results the same
//! way, but disagree on what to keep in the default category. Only report
//! line numbers. Different contracts are possible, so this stays advisory.
use regex::Regex;
use std::sync::LazyLock;
use worldbase_coding::smart_editor::{parse_file, LanguageId, ParsedFile, SyntaxNode};

pub(super) fn review(file: &ParsedFile, before: &str) -> Option<String> {
    if file.language != LanguageId::Python || before == file.source {
        return None;
    }
    let (one, all) = find(file)?;
    if before.contains("self.") {
        let previous = parse_file(&file.path, before).ok()?;
        if previous.has_syntax_errors() || find(&previous).is_some() {
            return None;
        }
    }
    Some(format!(
        "Grouped result check. Two methods use the same helper and categories. Line {one} returns an empty collection for the default category, but line {all} includes the helper's items under that category. Trace one nonempty unclassified group through both APIs. Distinguish a missing item from a present group with no unique label. Keep intentional differences."
    ))
}

#[derive(PartialEq, Eq)]
struct Rule<'a> {
    helper: &'a str,
    arity: usize,
    labels: Vec<(&'a str, bool)>,
    fallback: &'a str,
}

struct Branch<'a> {
    line: usize,
    label: &'a str,
    group: Option<&'a str>,
    bucket: Option<&'a str>,
}

fn effect(source: &str, line: usize) -> Option<Branch<'_>> {
    // The caller supplies one whole statement identified by the syntax tree.
    static PAIR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([A-Za-z_]\w*)\s*,\s*(?:([A-Za-z_]\w*)|set\(\)|\[\]|\(\))$").unwrap()
    });
    static ACCUMULATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([A-Za-z_]\w*)\[\s*([A-Za-z_]\w*)\s*\]\s*(?:(?:\|=|\+=)\s*([A-Za-z_]\w*)|\.(?:update|extend)\(\s*([A-Za-z_]\w*)\s*\))$").unwrap()
    });
    // Python permits a returned tuple to be surrounded by parentheses.
    // Unwrap just the outer pair, preserving the original source positions.
    let unwrapped = source.strip_prefix("return").and_then(|rest| {
        if !rest.starts_with(char::is_whitespace) && !rest.starts_with('(') {
            return None;
        }
        let pair = rest.trim();
        Some(
            pair.strip_prefix('(')
                .and_then(|inner| inner.strip_suffix(')'))
                .map(str::trim)
                .unwrap_or(pair),
        )
    });
    if let Some(m) = unwrapped.and_then(|pair| PAIR.captures(pair)) {
        return Some(Branch {
            line,
            label: m.get(1)?.as_str(),
            group: m.get(2).map(|v| v.as_str()),
            bucket: None,
        });
    }
    let m = ACCUMULATE.captures(source)?;
    Some(Branch {
        line,
        label: m.get(2)?.as_str(),
        group: Some(m.get(3).or_else(|| m.get(4))?.as_str()),
        bucket: Some(m.get(1)?.as_str()),
    })
}

fn single_statement(block: SyntaxNode<'_>) -> Option<SyntaxNode<'_>> {
    (block.kind() == "block" && block.named_child_count() == 1).then(|| block.named_child(0))?
}

fn statement<'a>(text: &'a str, node: SyntaxNode<'_>) -> Option<Branch<'a>> {
    if !matches!(node.kind(), "return_statement" | "expression_statement") {
        return None;
    }
    effect(text.get(node.byte_range())?, node.start_position().row + 1)
}

// Accept only an uninterrupted chain of category checks. Early returns
// may be written as separate ifs. Accumulators must be exclusive branches.
fn cases<'a>(
    text: &'a str,
    mut branch: SyntaxNode<'_>,
    items: &str,
    tag: &str,
) -> Option<(Vec<(&'a str, bool)>, Branch<'a>)> {
    if branch.kind() != "if_statement" {
        return None;
    }
    let mut labels = Vec::new();
    let mut bucket = None;
    let last = loop {
        let condition = branch.child_by_field_name("condition")?;
        if labels.len() >= 8
            || condition.kind() != "comparison_operator"
            || condition.named_child_count() != 2
            || condition.child(1)?.kind() != "=="
            || text.get(condition.named_child(0)?.byte_range())? != tag
        {
            return None;
        }
        let value = condition.named_child(1)?;
        let singleton = value.kind() == "set" && value.named_child_count() == 1;
        let label = if singleton {
            value.named_child(0)?
        } else {
            value
        };
        let body = single_statement(branch.child_by_field_name("consequence")?)?;
        let result = statement(text, body)?;
        if label.kind() != "identifier"
            || text.get(label.byte_range())? != result.label
            || result.group != Some(items)
            || (!labels.is_empty() && result.bucket != bucket)
            || labels.iter().any(|&(l, _)| l == result.label)
        {
            return None;
        }
        bucket = result.bucket;
        labels.push((result.label, singleton));
        let next = branch
            .child_by_field_name("alternative")
            .or_else(|| branch.next_named_sibling())?;
        match next.kind() {
            "else_clause" => break single_statement(next.child_by_field_name("body")?)?,
            "elif_clause" => branch = next,
            "if_statement" if bucket.is_none() => branch = next,
            "return_statement" if bucket.is_none() => break next,
            _ => return None,
        }
    };
    let fallback = statement(text, last)?;
    if labels.len() < 2
        || fallback.bucket != bucket
        || labels.iter().any(|&(l, _)| l == fallback.label)
        || fallback.group != bucket.map(|_| items)
    {
        return None;
    }
    Some((labels, fallback))
}

fn extract<'a>(text: &'a str, assign: SyntaxNode<'_>) -> Option<(Rule<'a>, Branch<'a>)> {
    let pattern = assign.child_by_field_name("left")?;
    let call = assign.child_by_field_name("right")?;
    if !matches!(pattern.kind(), "pattern_list" | "tuple_pattern")
        || pattern.named_child_count() != 2
        || call.kind() != "call"
    {
        return None;
    }
    let (a, b) = (pattern.named_child(0)?, pattern.named_child(1)?);
    let fun = call.child_by_field_name("function")?;
    if a.kind() != "identifier"
        || b.kind() != "identifier"
        || fun.kind() != "attribute"
        || text.get(fun.child_by_field_name("object")?.byte_range())? != "self"
    {
        return None;
    }
    let (items, tag) = (text.get(a.byte_range())?, text.get(b.byte_range())?);
    if items == tag || items == "_" || tag == "_" {
        return None;
    }
    let helper = text.get(fun.child_by_field_name("attribute")?.byte_range())?;
    let args = call.child_by_field_name("arguments")?;
    let mut cursor = args.walk();
    if args
        .named_children(&mut cursor)
        .any(|arg| arg.kind() != "identifier")
    {
        return None;
    }
    let mut next = assign.parent()?.next_named_sibling()?;
    // A traversal may mark the returned items as visited before distributing
    // them. Allow one simple union into a distinct name, never a call or an
    // update to the two values being compared.
    if next.kind() == "expression_statement" && next.named_child_count() == 1 {
        let update = next.named_child(0)?;
        let target = update.child_by_field_name("left")?;
        let label = text.get(target.byte_range())?;
        if update.kind() != "augmented_assignment"
            || target.kind() != "identifier"
            || label == items
            || label == tag
            || update.child(1)?.kind() != "|="
            || text.get(update.child_by_field_name("right")?.byte_range())? != items
        {
            return None;
        }
        next = next.next_named_sibling()?;
    }
    let (labels, default) = cases(text, next, items, tag)?;
    Some((
        Rule {
            helper,
            arity: args.named_child_count(),
            labels,
            fallback: default.label,
        },
        default,
    ))
}

fn find(file: &ParsedFile) -> Option<(usize, usize)> {
    let text = file.source.as_str();
    if !text.contains("self.") || !text.contains("return") || !text.contains("else") {
        return None;
    }
    let root = file.tree.root_node();
    if root.descendant_count() > 16_384 {
        return None;
    }
    let mut cursor = root.walk();
    for class in root
        .named_children(&mut cursor)
        .filter(|n| n.kind() == "class_definition")
    {
        let (mut singular, mut grouped) = (Vec::new(), Vec::new());
        let class_body = class.child_by_field_name("body")?;
        let mut cursor = class_body.walk();
        for method in class_body
            .named_children(&mut cursor)
            .filter(|n| n.kind() == "function_definition")
        {
            let name = text.get(method.child_by_field_name("name")?.byte_range())?;
            let receiver = method.child_by_field_name("parameters")?.named_child(0);
            if name.starts_with('_')
                || receiver.and_then(|n| text.get(n.byte_range())) != Some("self")
            {
                continue;
            }
            let mut work = vec![method.child_by_field_name("body")?];
            while let Some(node) = work.pop() {
                if matches!(
                    node.kind(),
                    "class_definition" | "function_definition" | "lambda"
                ) {
                    continue;
                }
                let mut cursor = node.walk();
                work.extend(node.named_children(&mut cursor));
                if node.kind() != "assignment" {
                    continue;
                }
                if let Some((rule, last)) = extract(text, node) {
                    if singular.len() + grouped.len() >= 32 {
                        return None;
                    }
                    let entries = if last.bucket.is_none() {
                        &mut singular
                    } else {
                        &mut grouped
                    };
                    entries.push((name, rule, last.line));
                }
            }
        }
        for (one, first, row) in &singular {
            for (all, second, line) in &grouped {
                if one != all && first == second {
                    return Some((*row, *line));
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAIR: &str = r#"
class Buckets:
    def item(self, key):
        matches, flags = self.split(key)
        if flags == {ACTIVE}:
            return ACTIVE, matches
        if flags == {INACTIVE}:
            return INACTIVE, matches
        return UNKNOWN, set()

    def summary(self):
        for key in self.keys:
            values, state = self.split(key)
            if state == {ACTIVE}:
                groups[ACTIVE] |= values
            elif state == {INACTIVE}:
                groups[INACTIVE] |= values
            else:
                groups[UNKNOWN] |= values
        return groups
"#;

    fn check(before: &str, after: &str) -> Option<String> {
        let file = parse_file(std::path::Path::new("buckets.py"), after).ok()?;
        assert!(!file.has_syntax_errors());
        review(&file, before)
    }

    #[test]
    fn parenthesized_return_values_keep_the_same_grouping_evidence() {
        for syntax in ["return (UNKNOWN, set())", "return( UNKNOWN, [] )"] {
            let sample = PAIR.replace("return UNKNOWN, set()", syntax);
            assert!(check("", &sample).is_some());
        }
        assert!(effect("returnValue, []", 1).is_none());
        assert!(check(
            "",
            &PAIR.replace("return UNKNOWN, set()", "return (UNKNOWN, matches)")
        )
        .is_none());
    }

    #[test]
    fn matches_corresponding_helpers_labels_and_default_paths_only() {
        let old = "class Buckets:\n    def item(self, key): pass\n    def summary(self): pass\n";
        for text in [
            PAIR.to_string(),
            PAIR.replace(" |= values", ".update(values)"),
            PAIR.replace(" |= values", ".extend(values)")
                .replace("set()", "[]"),
            PAIR.replace(" |= values", " += values")
                .replace("set()", "[]"),
            PAIR.replace("{ACTIVE}", "ACTIVE")
                .replace("{INACTIVE}", "INACTIVE"),
        ] {
            let note = check(old, &text).unwrap();
            assert!(note.contains("Line 9") && note.contains("line 19"));
            for private in ["ACTIVE", "split", "matches", "groups"] {
                assert!(!note.contains(private));
            }
        }
    }

    #[test]
    fn a_separate_union_can_track_items_but_reassignment_invalidates_the_comparison() {
        let branch = "            if state == {ACTIVE}";
        let with = |middle| PAIR.replace(branch, &format!("            {middle}\n{branch}"));
        assert!(check("", &with("covered |= values")).is_some());
        for edit in [
            "state |= values",
            "values |= values",
            "values = other",
            "covered |= others",
            "values.clear()",
            "other += values",
        ] {
            assert!(check("", &with(edit)).is_none());
        }
    }

    #[test]
    fn no_cross_class_comparisons_or_preexisting_and_inconsistent_patterns() {
        assert!(check(PAIR, &format!("# change\n{PAIR}")).is_none());
        for text in [
            PAIR.replace("UNKNOWN, set()", "UNKNOWN, matches"),
            PAIR.replace("UNKNOWN, set()", "UNKNOWN, other()"),
            PAIR.replace("groups[UNKNOWN]", "results[UNKNOWN]"),
            PAIR.replace("groups[UNKNOWN]", "groups[OTHER]"),
            PAIR.replace("groups[ACTIVE]", "groups[INACTIVE]"),
            PAIR.replace("groups[UNKNOWN] |= values", "groups[UNKNOWN] |= defaults"),
            PAIR.replace(
                "values, state = self.split(key)",
                "values, state = self.fetch(key)",
            ),
            PAIR.replace(
                "self.split(key)\n            if",
                "self.split(key, 3)\n            if",
            ),
            PAIR.replace("state == {ACTIVE}", "other == {ACTIVE}"),
            PAIR.replace("state == {ACTIVE}", "state != {ACTIVE}"),
            PAIR.replace("state == {ACTIVE}", "state == ACTIVE"),
            PAIR.replace("def summary", "def _summary"),
            PAIR.replace("    def summary", "class Other:\n    def summary"),
            PAIR.replace("else:", "else:\n                values = []"),
            format!("'''\n{PAIR}'''"),
        ] {
            assert!(check("", &text).is_none(), "{text}");
        }
    }
}
