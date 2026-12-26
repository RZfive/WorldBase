//! Distinguish JSON document layout from record streams, and check explicit
//! scalar types. Only a current user request can supply these constraints.
use super::output_review::{self, Review};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Default)]
pub(super) struct Contract {
    element: Option<ElementType>,
    warned: bool,
    stream: Option<String>,
}

impl Contract {
    pub fn requested(text: &str) -> Self {
        Self {
            element: ElementType::requested(text),
            ..Self::default()
        }
    }

    // A request for row layout and a request for a record stream are
    // different. Inspect only a named write, not examples read from disk.
    // Pause once, without creating an invalid file or changing any bytes.
    pub fn before_write(&mut self, request: &str, args: &Value) -> Option<&'static str> {
        let path = args["file_path"].as_str()?.trim_start_matches("./");
        if request.len() > 16_384
            || path.len() > 512
            || !path.rsplit_once('.')?.1.eq_ignore_ascii_case("json")
        {
            return None;
        }
        let text = args["content"].as_str()?;
        if !text.contains('\n') || text.len() > 65_536 {
            return None;
        }
        let lower = request.to_ascii_lowercase();
        let mentions = |terms: &[&str]| terms.iter().any(|s| lower.contains(s));
        let stream = requests_stream(&lower);
        if !stream
            && (self.warned
                || !mentions(&[
                    "per line",
                    "each line",
                    "each row",
                    "one row",
                    "single json document",
                    "每行",
                    "逐行",
                    "一行一",
                    "单个 json",
                    "单个json",
                ])
                || mentions(&[
                    "fixture",
                    "invalid json",
                    "malformed",
                    "verbatim",
                    "preserve the format",
                    "原样",
                    "保留原格式",
                    "无效",
                    "反例",
                ]))
        {
            return None;
        }
        output_review::separate_json_values(text)?;
        if stream {
            self.stream = Some(path.to_owned());
            return None;
        }
        self.warned = true;
        Some("Not saved. Multiple JSON values cannot be parsed as one .json document. Keep one row per line inside ONE outer array, with commas between rows. Resubmit the complete file with the original values and types. Use a stream only if independent records are explicitly required.")
    }

    pub fn review(&self, receipt: &Value) -> Option<Review> {
        if let Some(path) = &self.stream {
            if receipt["file_path"]
                .as_str()
                .is_some_and(|p| p.trim_start_matches("./") == path)
                && receipt["after_content"].as_str().is_some_and(|text| {
                    output_review::separate_json_values(text).is_some()
                        && text.lines().all(|line| !line.trim().is_empty())
                })
            {
                return None;
            }
        }
        output_review::check(receipt).or_else(|| self.element.and_then(|kind| kind.review(receipt)))
    }
}

// A .jsonl input file or a negative example must not suppress validation
// of a requested .json output. Ambiguous instructions retain readback review.
fn requests_stream(text: &str) -> bool {
    static STREAM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
        r"(?-u:\b)(?:jsonl|ndjson|json[- ]lines|newline[- ]delimited|",
        r"json(?: object| array| value| record)? per line|each line (?:is a json|standalone|independently)|",
        r"no outer array|without an outer array)(?-u:\b)",
        r"|(?:独立的?|每行一个)\s*json|逐行解析|每行可解析|(?:不加|不要|无需)外层"
    )).unwrap()
    });
    STREAM.find_iter(text).any(|found| {
        let left = text[..found.start()].trim_end_matches([' ', '\t', '`', '"', '\'']);
        let right = text[found.end()..].trim_start();
        ![
            ".",
            "not",
            "not use",
            "never use",
            "avoid",
            "from",
            "read",
            "convert",
            "input",
            "读取",
            "输入",
            "禁止",
            "不要",
            "不用",
            "不使用",
        ]
        .iter()
        .any(|s| left.ends_with(s))
            && !right.starts_with("input")
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ElementType {
    Number,
    Boolean,
    String,
}

impl ElementType {
    pub fn requested(text: &str) -> Option<Self> {
        // Keep this conservative. Do not infer a homogeneous type from an
        // example, a source column, or an isolated file extension.
        if text.len() > 16_384 {
            return None;
        }
        let text = text.to_ascii_lowercase();
        if !text.contains("json")
            || !["array", "list", "数组", "列表"]
                .iter()
                .any(|s| text.contains(s))
            || ["jsonl", "json lines", "ndjson", "jsonc"]
                .iter()
                .any(|s| text.contains(s))
        {
            return None;
        }
        static DECLARATION: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"\b(?:return|emit|output|write|use|as|array of|list of)\s+(?:only\s+)?(?:json\s+)?",
                r"(numbers?|integers?|numeric values?|booleans?|strings?)\b",
                r"|(?:输出|返回|写成|写入|使用|用|类型为|均为|必须是|必须为)(?:\s*json\s*)?",
                r"(数字|数值|整数|布尔值?|字符串)"
            )).unwrap()
        });
        let mut expected = None;
        for found in DECLARATION.captures_iter(&text) {
            let prefix = &text[..found.get(0)?.start()];
            if ["not", "never", "don't", "不要", "禁止", "不", "勿", "别"]
                .iter()
                .any(|s| prefix.trim_end().ends_with(s))
            {
                return None;
            }
            let kind = found.get(1).or_else(|| found.get(2))?.as_str();
            let ty = if kind.starts_with('b') || kind.starts_with("布尔") {
                Self::Boolean
            } else if kind.starts_with('s') || kind == "字符串" {
                Self::String
            } else {
                Self::Number
            };
            if expected.replace(ty).is_some_and(|prev| prev != ty) {
                return None;
            }
        }
        expected
    }

    // Only a simple, reversible type mismatch warrants a review. Leading
    // zeroes, mixed types, nested arrays and arbitrary text may be intentional.
    pub fn review(self, receipt: &Value) -> Option<Review> {
        if !receipt["file_path"]
            .as_str()?
            .rsplit_once('.')?
            .1
            .eq_ignore_ascii_case("json")
        {
            return None;
        }
        let text = receipt["after_content"].as_str()?;
        if text.len() > 32_768 || !text.trim_start().starts_with('[') {
            return None;
        }
        let rows = serde_json::from_str::<Vec<Value>>(text).ok()?;
        if !(1..=512).contains(&rows.len()) {
            return None;
        }
        let mut first = None;
        let mut count = 0;
        for (index, value) in rows.iter().enumerate() {
            match (self, value) {
                (_, Value::Null)
                | (Self::Number, Value::Number(_))
                | (Self::Boolean, Value::Bool(_))
                | (Self::String, Value::String(_)) => continue,
                (Self::Number, Value::String(s))
                    if s.len() <= 64
                        && s.trim() == s
                        && serde_json::from_str::<serde_json::Number>(s).is_ok() => {}
                (Self::Boolean, Value::String(s)) if matches!(s.as_str(), "true" | "false") => {}
                (Self::String, Value::Number(_) | Value::Bool(_)) => {}
                _ => return None,
            }
            first.get_or_insert(index + 1);
            count += 1;
        }
        let first = first?;
        let issue = match self {
            Self::Number => "Numbers are quoted as strings. JSON numbers have no quotes.",
            Self::Boolean => "Booleans are quoted as strings. JSON true and false have no quotes.",
            Self::String => "The array contains unquoted numbers or booleans where strings appear to be requested.",
        };
        Some(Review::Discrepancy(format!(
            "Check the requested JSON element type. {issue} Affected items: {count}, starting at position {first} (one-based). Correct type errors before finishing. Preserve deliberate labels, IDs and exceptions."
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_input_format_never_disables_output_checks() {
        for text in [
            "Convert source.jsonl to out.json, one record per line.",
            "Convert JSON Lines input to out.json with one row per line.",
            "One row per line in out.json. Do not use JSONL.",
            "把 a.ndjson 转为 out.json，每行一个数组，不使用 JSON Lines。",
        ] {
            let mut policy = Contract::requested(text);
            let args = json!({"file_path":"out.json","content":"[1]\n[2]"});
            assert!(policy.before_write(text, &args).is_some(), "{text}");
            assert!(
                policy.before_write(text, &args).is_none(),
                "review only once"
            );
            assert!(matches!(
                policy.review(&json!({"file_path":"out.json","after_content":"[1]\n[2]"})),
                Some(Review::Discrepancy(_))
            ));
        }
    }

    #[test]
    fn only_the_declared_stream_is_exempt_and_each_line_must_still_be_valid() {
        let request = "Write a.json as JSON Lines, one entry per line.";
        let mut policy = Contract::requested(request);
        let args = json!({"file_path":"a.json","content":"[1]\r\n[2]\r\n"});
        assert!(policy.before_write(request, &args).is_none());
        let result = |path: &str, content: &str| json!({"file_path":path,"after_content":content});
        assert!(policy.review(&result("a.json", "[1]\r\n[2]\r\n")).is_none());
        for receipt in [
            result("b.json", "[1]\n[2]"),
            result("a.json", "[1]\n\n[2]"),
            result("a.json", "[1]\n[2"),
            result("a.json", "{\"x\":1,\"x\":2}\n[2]"),
        ] {
            assert!(policy.review(&receipt).is_some());
        }
    }

    #[test]
    fn only_explicit_unambiguous_contracts_are_selected() {
        for (text, kind) in [
            ("Return JSON numbers in a flat array.", ElementType::Number),
            (
                "Create out.json as an array of integers.",
                ElementType::Number,
            ),
            (
                "结果写入 result.json，数组元素均为布尔值。",
                ElementType::Boolean,
            ),
            ("Use strings in this JSON list.", ElementType::String),
        ] {
            assert_eq!(ElementType::requested(text), Some(kind));
        }
        for text in [
            "Write a JSON array with codes and dates.",
            "A list of numbers in CSV.",
            "Do not use numbers in this JSON array.",
            "Write JSON Lines. Return numbers in each array.",
            "For this JSON list use integers for counts and use strings for names.",
            "JSON 数组，不要用数字。",
        ] {
            assert_eq!(ElementType::requested(text), None, "{text}");
        }
    }

    #[test]
    fn diagnoses_type_only_without_echoing_values_or_coercing_labels() {
        let row =
            |data: Value| json!({"file_path":"report.JSON", "after_content":data.to_string()});
        let Some(Review::Discrepancy(note)) =
            ElementType::Number.review(&row(json!([1, null, "-9372.5", "2e4"])))
        else {
            panic!("missing type warning")
        };
        assert!(note.contains("position 3") && !note.contains("9372"));
        assert!(ElementType::Boolean
            .review(&row(json!([false, "true"])))
            .is_some());
        assert!(ElementType::String.review(&row(json!(["a", 5]))).is_some());
        for data in [
            json!([]),
            json!(["003"]),
            json!(["1.2.3"]),
            json!([" 2"]),
            json!(["1", "kg"]),
            json!([["2"]]),
            json!([0, -2.1, null]),
            json!({"values":["1"]}),
            json!(vec!["1"; 513]),
        ] {
            assert!(
                ElementType::Number.review(&row(data.clone())).is_none(),
                "{data}"
            );
        }
        assert!(ElementType::Number
            .review(&json!({"file_path":"file.js","after_content":r#"["2"]"#}))
            .is_none());
    }
}
