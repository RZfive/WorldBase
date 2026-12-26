//! Compare the shape of numeric maps in an example to the description of
//! their difference. The example alone cannot decide how an update works.
use super::super::Keys;
use serde_json::Value;

fn overlap(text: &str) -> Option<usize> {
    let Keys(false) = serde_json::from_str(text).ok()? else {
        return None;
    };
    let record: Value = serde_json::from_str(text).ok()?;
    let fields = record.as_object()?;
    if fields.len() > 16
        || !fields.values().filter_map(Value::as_str).any(|s| {
            [" - ", " − ", " minus ", "减去"].iter().any(|op| {
                s.split_once(op).is_some_and(|(left, right)| {
                    [left, right]
                        .iter()
                        .all(|part| part.chars().any(char::is_alphabetic))
                })
            })
        })
    {
        return None;
    }
    let maps = fields
        .values()
        .filter_map(Value::as_object)
        .collect::<Vec<_>>();
    let [left, right] = maps.as_slice() else {
        return None;
    };
    if maps.iter().any(|m| {
        m.is_empty()
            || m.len() > 32
            || m.keys().any(|s| s.is_empty())
            || !m.values().all(Value::is_number)
    }) {
        return None;
    }
    let shared = left.keys().filter(|key| right.contains_key(*key)).count();
    (shared > 0).then_some(shared)
}

pub(super) fn note(source: &str) -> Option<String> {
    let mut lines = source.lines().enumerate();
    while let Some((i, start)) = lines.next() {
        let fence = match start.trim() {
            "```json" | "```JSON" => "```",
            "~~~json" | "~~~JSON" => "~~~",
            _ => continue,
        };
        let mut example = String::new();
        let end = loop {
            let (j, line) = lines.next()?;
            if line.trim() == fence {
                break j;
            }
            example.push_str(line);
            example.push('\n');
        };
        let Some(count) = overlap(&example) else {
            continue;
        };
        return Some(format!(
            "Example on lines {}–{end} has two numeric maps with {count} shared key(s) and a difference expression. Separate storage rules from the net total. For opposite updates check partial, exact and excess cancellation, whether zero entries remain, and unrelated keys. Follow explicit rules and examples. State any consequential assumption if underspecified.",
            i + 2
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matching_is_structural_and_exposes_only_locations_and_counts() {
        let sample = r#"{"added":{"001":2,"secret":2.1},"removed":{"secret":1,"1":7},"status":"sum of additions minus sum of removals"}"#;
        let source = format!("Totals\r\n```json\r\n{sample}\r\n```");
        let note = super::super::note(&source).unwrap();
        assert!(note.contains("lines 3–3") && note.contains("1 shared key"));
        assert!(!note.contains("secret") && !note.contains("added"));
        assert!(note.contains("assumption"));
        assert_eq!(overlap(&sample.replace(" minus ", "减去")), Some(1));
        assert_eq!(overlap(&sample.replace(" minus ", " − ")), Some(1));
    }

    #[test]
    fn decline_disjoint_non_numeric_duplicate_or_unclosed_examples() {
        let shared = r#"{"a":{"x":2},"b":{"x":1},"delta":"credit - debit"}"#;
        assert_eq!(overlap(shared), Some(1));
        for other in [
            shared.replace(" - ", " and "),
            shared.replacen("\"x\"", "\"y\"", 1),
            shared.replace(":2", ":null"),
            shared.replace(":1", ":1,\"x\":3"),
            shared.replace("\"a\"", "\"b\""),
            shared.replace("\"delta\"", "\"z\":{\"x\":2},\"delta\""),
        ] {
            assert_eq!(overlap(&other), None);
        }
        assert!(note(shared).is_none());
        assert!(note(&format!("~~~json\n{shared}")).is_none());
        assert!(note(&format!("```js\n{shared}\n```")).is_none());
    }
}
