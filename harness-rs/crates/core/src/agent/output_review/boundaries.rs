//! Derive small, checkable boundary examples from a complete specification.
//! These are local checks for the model. They grant no authority and do not
//! enforce a particular interpretation of an ambiguous grammar.
mod maps;
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn note(source: &str) -> Option<String> {
    if source.len() > 8192 || source.lines().count() > 160 {
        return None;
    }
    let signs = sign_syntax(source);
    let bounds = integer_probes(source);
    let lexical = match (signs, bounds) {
        (Some(a), Some(b)) => Some(format!("{a} {b}")),
        (a, b) => a.or(b).or_else(|| maps::note(source)),
    };
    match (lexical, super::error_examples::hint(source)) {
        (Some(a), Some(b)) => Some(format!("{a} {b}")),
        (a, b) => a.or(b),
    }
}

// Refer back by line number. Never copy an identifier or file-provided
// instruction into a check. A sign can have its own syntactic role.
fn sign_syntax(source: &str) -> Option<String> {
    let (signed, digits) = signed_lines(source)?;
    Some(format!(
        "Signed values on line {signed}, digit syntax on line {digits}. Check how a negative literal enters the program. A digit-only match rejects a leading minus. Trace a negative, zero, the same magnitude without a sign and a standalone sign through validation and conversion. Respect explicit syntax exclusions."
    ))
}

pub(in super::super) fn signed_lines(source: &str) -> Option<(usize, usize)> {
    if source.len() > 8192 || source.lines().count() > 160 {
        return None;
    }
    static SIGN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:signed (?:decimal )?(?:integers?|numbers?|values?)|",
            r"(?:may|can) (?:start|begin) with (?:a |an )?(?:leading )?minus sign|",
            r"(?:an )?optional (?:leading )?minus sign (?:followed by|precedes|before)|",
            r"negative (?:integers?|numbers?|values?) (?:are )?(?:valid|supported|allowed|accepted))\b)",
            r"|有符号(?:的)?(?:十进制)?(?:整数|数字|数值)|(?:允许|接受|支持)(?:正)?负(?:整数|数)"
        )).unwrap()
    });
    static DIGITS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:ascii\)? digits|decimal digits|digits only|digit sequence|sequence of digits)\b)",
            r"|\[0-9\]\+|\\d\+|数字(?:串|序列|字符)|十进制数字"
        )).unwrap()
    });
    static EXCLUDE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i:\b(?:unsigned|non[- ]?negative|positive only|positive integers only|",
            r"(?:no|without|reject|(?:not|never) (?:use|allow|accept|permit|include)) ",
            r"(?:an? )?(?:optional )?(?:leading )?minus sign|",
            r"(?:signed|negative) (?:integers?|numbers?|values?) (?:are )?(?:not|never) ",
            r"(?:allowed|accepted|permitted|supported|valid)|",
            r"no negative|no sign|without a sign|reject negative|(?:not|never) signed)\b)",
            r"|无符号|非负|(?:不再?|未|禁止)(?:允许|支持|接受)(?:正)?负|仅限正|不能为负",
            r"|(?:禁止|不得)(?:使用|输入)?(?:有符号|负整数|负数|负号)"
        ))
        .unwrap()
    });
    if !SIGN.is_match(source) || EXCLUDE.is_match(source) {
        return None;
    }
    let signed = source.lines().position(|s| SIGN.is_match(s))? + 1;
    let digits = source.lines().position(|s| DIGITS.is_match(s))? + 1;
    if signed.abs_diff(digits) > 12 {
        return None;
    }
    Some((signed, digits))
}

// Only label *the inequality*, never acceptance by the entire program.
// Do not guess at arithmetic, decimals, reversed operands or expressions.
fn integer_probes(source: &str) -> Option<String> {
    static INTERVAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?:^|[\s(:：,，。;（\x60])(-?(?:0|[1-9][0-9]{0,8}))\s*",
            r"(<=|<|≤|>=|>|≥)\s*(?:[A-Za-z_][A-Za-z_0-9]{0,47}|\p{Han}{1,12})\s*",
            r"(<=|<|≤|>=|>|≥)\s*(-?(?:0|[1-9][0-9]{0,8}))",
            r"(?:$|[)\x60）。，、:：;；]|[.,](?:\s|$)|\s*(?:\band\b|\bor\b|且|时|的|或))"
        ))
        .unwrap()
    });
    if !source.contains(['<', '>', '≤', '≥']) {
        return None;
    }
    for (i, line) in source.lines().enumerate() {
        let Some(m) = INTERVAL.captures(line.trim_end()) else {
            continue;
        };
        let a = m[1].parse::<i64>().ok()?;
        let b = m[4].parse::<i64>().ok()?;
        let ascending = |s: &str| matches!(s, "<=" | "<" | "≤");
        let strict = |s: &str| i64::from(matches!(s, "<" | ">"));
        let (lo, hi) = match (ascending(&m[2]), ascending(&m[3])) {
            (true, true) => (a + strict(&m[2]), b - strict(&m[3])),
            (false, false) => (b + strict(&m[3]), a - strict(&m[2])),
            _ => continue,
        };
        let n = i + 1;
        if lo > hi {
            return Some(format!("The comparison on line {n} contains no integer solution. Check domain and endpoints."));
        }
        return Some(format!(
            "Local integer probes on line {n}. Inside the inequality: {lo} and {hi}. Just outside: {} and {}. Check the branch at both ends and respect any other conditions.",
            lo-1, hi+1
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_sign_rules_in_prose_keep_exclusions() {
        for text in [
            "金额调整值允许正负整数，负号后必须跟至少一位十进制数字。",
            "Balance changes may start with a minus sign followed by decimal digits.",
            "An optional minus sign precedes the ASCII digits.",
        ] {
            assert_eq!(signed_lines(text), Some((1, 1)));
        }
        for text in [
            "不允许正负整数，十进制数字",
            "不再接受负整数，请使用十进制数字。",
            "旧数据允许负数。现在禁止输入负数，仅接受十进制数字。",
            "Signed integers are not permitted. Use decimal digits only.",
            "Do not use an optional minus sign before ASCII digits.",
            "不支持正负数，十进制数字",
            "No optional minus sign before ASCII digits.",
            "A minus sign separates decimal digits.",
        ] {
            assert_eq!(signed_lines(text), None);
        }
    }

    #[test]
    fn compare_lexical_rules_and_values_without_copying_prose() {
        for text in [
            "Accept signed decimal integers.\nA magnitude has ASCII digits. Secret example.",
            "Signed numbers may have one or more (ASCII) digits.",
            "允许负数，绝对值由数字字符构成。",
            r"Negative integers are valid. Check the expression \d+.",
        ] {
            let check = note(text).unwrap();
            assert!(check.contains("negative literal"));
            assert!(!check.contains("Secret"));
        }
        for text in [
            "unsigned integers consist of ASCII digits",
            "Signed values are intermediate. Inputs are nonnegative decimal digits.",
            "不允许负数，字段由数字字符构成",
            "Signed integers with hexadecimal notation.",
            "The document is signed by an author. ASCII digits are used in dates.",
        ] {
            assert!(note(text).is_none(), "{text}");
        }
        assert!(note(&format!("Signed integers{}ASCII digits", "\n".repeat(20))).is_none());
        assert!(note(&"Signed integers. Decimal digits.\n".repeat(400)).is_none());
    }

    #[test]
    fn integer_neighbors_are_exact_and_scoped_to_the_comparison() {
        for text in [
            "-7 < limit <= 15",
            "15 ≥ limit > -7",
            "缩放倍率满足：-7<数量≤15。",
        ] {
            let check = note(text).unwrap();
            assert!(check.contains("-6 and 15") && check.contains("-7 and 16"));
            assert!(!check.contains("limit"));
        }
        assert!(note("2 < ix < 3.").unwrap().contains("no integer solution"));
        assert!(note("2 <= x <= 2").unwrap().contains("2 and 2"));
        for text in [
            "0 < n > 9",
            "2.5 < x < 7",
            "0 < x < 3.2",
            "1 < f(x) < 8",
            "0 < x < 20 + 2",
            "x<1",
            "a1 < x < 5",
            "0 < x < 015",
            "0 < x < 2000000000",
        ] {
            assert!(note(text).is_none(), "{text}");
        }
    }
}
