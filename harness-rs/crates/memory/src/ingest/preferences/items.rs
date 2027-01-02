//! An explicit enumeration is multiple observations. Store two literal spans
//! per item so editing one does not leave it in another item's evidence.
use super::{
    parse_change, permission_statement, PreferenceChange, TEMPORARY_OR_AMBIGUOUS, UNSAFE_STATEMENT,
};
use regex::Regex;
use std::sync::LazyLock;

static PREDICATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)^(我(?:喜欢[吃喝]?|爱[吃喝]|不喜欢[吃喝]?|讨厌)|I (?:like|love|dislike|hate)(?: both)?)$"
).unwrap()
});

/// Validate the two spans independently. The joined text is used to verify
/// meaning only. It is never persisted or presented as a verbatim quote.
pub(crate) fn item_fact(predicate: &str, item: &str) -> Option<String> {
    static SIMPLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{L}][\p{L}\x20+.#-]{0,30}$").unwrap());
    static QUALIFIER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)不|别|没|只|但|更|最|尤其|很|除|或者|还是|以及|一起|搭配|混合|各自|时候|偶尔|有时|喜欢|讨厌|[我你他她]|[了的时才]$|\b(?:and|or|except|not|only|never|but|too|very|together|when|without|with|rather|mostly|sometimes|really|like|love|dislike|hate|my|i|you|we|they)\b"
    ).unwrap()
    });
    if !PREDICATE.is_match(predicate)
        || !SIMPLE.is_match(item)
        || QUALIFIER.is_match(item)
        || item.trim() != item
        || item.contains("  ")
        || item.contains("..")
        || item.ends_with('.')
        || permission_statement(item)
    {
        return None;
    }
    let text = if predicate.starts_with('我') {
        if item.contains('和')
            || item.starts_with(['吃', '喝']) && predicate.ends_with(['吃', '喝'])
        {
            return None;
        }
        format!("{predicate}{item}")
    } else {
        let end = predicate
            .to_ascii_lowercase()
            .strip_suffix(" both")
            .map_or(predicate.len(), str::len);
        format!("{} {item}", &predicate[..end])
    };
    let PreferenceChange::Record(fact, _, None) = parse_change(&text)? else {
        return None;
    };
    if !super::preference_key(&fact)?.starts_with("affinity:") {
        return None;
    }
    Some(fact)
}

pub(super) fn enumeration(sentence: &str) -> Option<Vec<PreferenceChange<'_>>> {
    if sentence.len() > 512
        || !sentence.contains(['、', ',']) && !sentence.to_ascii_lowercase().contains(" both ")
        || TEMPORARY_OR_AMBIGUOUS.is_match(sentence)
        || UNSAFE_STATEMENT.is_match(sentence)
        || permission_statement(sentence)
        || worldbase_privacy::Redactor::default().mask(&mut sentence.to_owned())
    {
        return None;
    }
    let text = sentence
        .trim_end_matches(['。', '.', '！', '!', '；', ';'])
        .trim();
    static CHINESE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(我(?:喜欢[吃喝]?|爱[吃喝]|不喜欢[吃喝]?|讨厌))(.+、.+)$").unwrap()
    });
    static ENGLISH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(I (?:like|love|dislike|hate)(?: both)?) (.+ and .+)$").unwrap()
    });
    static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i),? and |, ").unwrap());
    let parts = CHINESE.captures(text).or_else(|| ENGLISH.captures(text))?;
    let prefix = parts.get(1)?.as_str();
    let body = parts.get(2)?.as_str();
    // A bare conjunction is often a single concept (e.g. "fish and chips").
    let items: Vec<_> = if prefix.starts_with('我') {
        body.split('、').collect()
    } else {
        let items: Vec<_> = SEPARATOR.split(body).collect();
        if prefix.to_ascii_lowercase().ends_with(" both") {
            if items.len() != 2 {
                return None;
            }
        } else if items.len() < 3 || !body.contains(',') {
            return None;
        }
        items
    };
    if !(2..=8).contains(&items.len()) {
        return None;
    }
    items
        .into_iter()
        .map(|value| {
            let value = value.trim();
            Some(PreferenceChange::Record(
                item_fact(prefix, value)?,
                value,
                Some(prefix),
            ))
        })
        .collect()
}
