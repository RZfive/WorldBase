//! The parser behind `req.query` and form bodies. It follows the `qs`
//! library with `allowPrototypes` on, which is what Express and body-parser
//! use, so a client that sends `a[b]=1` or `a[]=1` gets the same structure it
//! got from the TypeScript server.

use serde_json::{Map, Value};

/// Settings that differ between Express's query parser and body-parser's form parser.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct QsOptions {
    /// Numeric keys smaller than this are array indexes; from this number on they are object keys.
    array_limit: f64,
    /// How many bracket levels a key may have.
    depth: usize,
    /// Whether a key with more than `depth` levels is an error. When it is not, the rest of the key
    /// stays as a literal name.
    strict_depth: bool,
}

/// Express's default query parser.
pub(crate) const QUERY: QsOptions = QsOptions {
    array_limit: 20.0,
    depth: 5,
    strict_depth: false,
};

/// body-parser's form parser for a body with `parameters` parameters.
///
/// `parameters` must be below the parameter limit; the caller checks that first.
pub(crate) fn form(parameters: usize) -> QsOptions {
    QsOptions {
        array_limit: f64::max(100.0, parameters as f64),
        depth: 32,
        strict_depth: true,
    }
}

/// A form key nested deeper than `QsOptions::depth` allows. Express's query parser never produces
/// this; body-parser turns it into a 400.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DepthExceeded;

/// Parses `input` (no leading `?`) into the same structure `qs.parse` returns.
pub(crate) fn parse(input: &str, options: QsOptions) -> Result<Value, DepthExceeded> {
    if input.is_empty() {
        return Ok(Value::Object(Map::new()));
    }

    let mut result = Node::Obj(Vec::new(), None);
    for (key, value) in split_values(input, options.array_limit) {
        // The first pass keeps an empty key only so that the pair can be dropped here.
        if let Some(chain) = split_key(&key, options)? {
            let built = build(&chain, value, options);
            result = merge(result, built, options.array_limit);
        }
    }

    Ok(to_json(&compact(result)))
}

/// The value of a query key when it appeared exactly once and had no brackets, as in
/// `typeof req.query[key] === 'string'`.
pub(crate) fn flat_string<'a>(query: &'a Value, key: &str) -> Option<&'a str> {
    query.get(key).and_then(Value::as_str)
}

/// The number of `&` in a form body, stopping at `limit`: `None` means "at least `limit`", which
/// body-parser refuses before parsing.
pub(crate) fn count_parameters(body: &str, limit: usize) -> Option<usize> {
    let mut count = 0;
    for _ in body.match_indices('&') {
        count += 1;
        if count == limit {
            return None;
        }
    }
    Some(count)
}

const PARAMETER_LIMIT: usize = 1000;

/// A JSON value in the making. qs builds plain JavaScript values and only turns sparse arrays
/// into dense ones at the very end, so the intermediate form has to keep holes and the few
/// places where a value is used as a property name.
#[derive(Clone, Debug, PartialEq)]
enum Node {
    Str(String),
    /// What qs writes when a string value has to become a property name.
    Flag,
    /// `None` is a hole.
    Arr(Vec<Option<Node>>),
    /// `max_index` is set on the object qs builds instead of an array that outgrew the array limit.
    Obj(Vec<(String, Node)>, Option<f64>),
}

fn split_values(input: &str, array_limit: f64) -> Vec<(String, Node)> {
    // Encoded brackets take part in the key structure like literal ones do.
    let clean = decode_brackets(input);
    let mut values: Vec<(String, Node)> = Vec::new();

    for part in split_limited(&clean, PARAMETER_LIMIT) {
        // qs splits the key at the first `]=`, or at the first `=` when there is none, so that
        // `a[b]=c=d` gives the value `c=d`.
        let equals = match part.find("]=") {
            Some(at) => at + 1,
            None => part.find('=').unwrap_or(part.len()),
        };
        let (key, value) = if equals < part.len() {
            (
                decode(&part[..equals]),
                Node::Str(decode(&part[equals + 1..])),
            )
        } else {
            (decode(part), Node::Str(String::new()))
        };

        match values.iter_mut().find(|(name, _)| *name == key) {
            Some(existing) => {
                existing.1 = combine(
                    std::mem::replace(&mut existing.1, Node::Flag),
                    value,
                    array_limit,
                )
            }
            None => values.push((key, value)),
        }
    }

    values
}

/// `String.prototype.split` with a limit: the pieces beyond the limit are dropped.
fn split_limited(input: &str, limit: usize) -> Vec<&str> {
    let mut parts: Vec<&str> = input.split('&').collect();
    parts.truncate(limit);
    parts
}

fn decode_brackets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(at) = rest.find('%') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        let marker = tail.get(..3);
        let bracket = match marker {
            Some("%5B" | "%5b") => Some('['),
            Some("%5D" | "%5d") => Some(']'),
            _ => None,
        };
        match bracket {
            Some(ch) => {
                out.push(ch);
                rest = &tail[3..];
            }
            None => {
                out.push('%');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// qs's decoder: `+` is a space, percent sequences are decoded, and a string that does not
/// decode is kept as it is rather than rejected.
pub(crate) fn decode(input: &str) -> String {
    let prepared = input.replace('+', " ");
    decode_uri_component(&prepared).unwrap_or(prepared)
}

/// `decodeURIComponent`: every `%` must introduce two hex digits, and the decoded bytes must be
/// well-formed UTF-8. Anything else is `None`.
pub(crate) fn decode_uri_component(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = bytes.get(index + 1).copied().and_then(hex_value)?;
            let low = bytes.get(index + 2).copied().and_then(hex_value)?;
            out.push(high << 4 | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Splits a decoded key into the brackets-free name and its bracket groups.
///
/// `None` for an empty key, which qs drops.
fn split_key(key: &str, options: QsOptions) -> Result<Option<Vec<String>>, DepthExceeded> {
    if key.is_empty() {
        return Ok(None);
    }

    let groups = bracket_groups(key);
    let mut chain = Vec::new();
    if let Some(&(first, _)) = groups.first() {
        if first > 0 {
            chain.push(key[..first].to_owned());
        }
    } else {
        chain.push(key.to_owned());
    }

    let used = groups.len().min(options.depth);
    chain.extend(
        groups[..used]
            .iter()
            .map(|&(start, end)| key[start..end].to_owned()),
    );

    if let Some(&(start, _)) = groups.get(options.depth) {
        if options.strict_depth {
            return Err(DepthExceeded);
        }
        // Past the depth limit the rest of the key is a literal name wrapped in brackets.
        let mut literal = String::from("[");
        literal.push_str(&key[start..]);
        literal.push(']');
        chain.push(literal);
    }

    Ok(Some(chain))
}

/// The ranges of `\[([^[\]]*)\]` matches in `key`.
fn bracket_groups(key: &str) -> Vec<(usize, usize)> {
    let bytes = key.as_bytes();
    let mut groups = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'[' {
            let inner = bytes[index + 1..]
                .iter()
                .position(|&byte| byte == b']' || byte == b'[')
                .map(|offset| index + 1 + offset);
            match inner {
                // A group ends at the first `]` that comes before any other `[`.
                Some(end) if bytes[end] == b']' => {
                    groups.push((index, end + 1));
                    index = end + 1;
                }
                _ => index += 1,
            }
        } else {
            index += 1;
        }
    }
    groups
}

/// Builds the object for one key from the inside out.
fn build(chain: &[String], value: Node, options: QsOptions) -> Node {
    let mut leaf = value;
    for root in chain.iter().rev() {
        leaf = if root == "[]" {
            match leaf {
                // An array that already overflowed is kept as the object it became.
                overflow @ Node::Obj(_, Some(_)) => overflow,
                other => combine(Node::Arr(Vec::new()), other, options.array_limit),
            }
        } else {
            let name = root
                .strip_prefix('[')
                .and_then(|inner| inner.strip_suffix(']'))
                .unwrap_or(root);
            // Only a bracketed, canonically written non-negative integer is an array index.
            match array_index(name).filter(|_| name.len() + 2 == root.len()) {
                Some(index) if index < options.array_limit => {
                    let mut items = vec![None; index as usize];
                    items.push(Some(leaf));
                    Node::Arr(items)
                }
                Some(index) => {
                    let mut entries = Vec::new();
                    set(&mut entries, &number_key(index), leaf);
                    Node::Obj(entries, Some(index))
                }
                None if name != "__proto__" => {
                    let entries = vec![(name.to_owned(), leaf)];
                    Node::Obj(entries, None)
                }
                None => Node::Obj(Vec::new(), None),
            }
        };
    }
    leaf
}

/// `parseInt(key, 10)` when `String(that number)` prints the key again. qs only treats such keys
/// as indexes, which is why `01`, `1e2` and `-1` stay object keys.
fn array_index(key: &str) -> Option<f64> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    // From 1e21 on JavaScript prints numbers with an exponent, so no key of digits round-trips.
    let value: f64 = key.parse().ok()?;
    (value < 1e21 && number_key(value) == key).then_some(value)
}

/// `String(number)` for the non-negative integers that act as indexes.
fn number_key(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_owned()
    } else {
        format!("{value}")
    }
}

fn set(entries: &mut Vec<(String, Node)>, key: &str, value: Node) {
    match entries.iter_mut().find(|(name, _)| name == key) {
        Some(slot) => slot.1 = value,
        None => entries.push((key.to_owned(), value)),
    }
}

/// `[].concat(a, b)`, kept as an array while it fits within the array limit.
fn combine(first: Node, second: Node, array_limit: f64) -> Node {
    if let Node::Obj(mut entries, Some(max_index)) = first {
        let next = max_index + 1.0;
        set(&mut entries, &number_key(next), second);
        return Node::Obj(entries, Some(next));
    }

    let mut items = Vec::new();
    match first {
        Node::Arr(more) => items.extend(more),
        other => items.push(Some(other)),
    }
    match second {
        Node::Arr(more) => items.extend(more),
        other => items.push(Some(other)),
    }
    if items.len() as f64 > array_limit {
        return overflow_object(items);
    }
    Node::Arr(items)
}

/// The object qs builds once an array has more than `array_limit` elements, with the largest
/// index remembered so that later values can be appended.
fn overflow_object(items: Vec<Option<Node>>) -> Node {
    let max_index = items.len() as f64 - 1.0;
    Node::Obj(array_to_entries(items), Some(max_index))
}

fn array_to_entries(items: Vec<Option<Node>>) -> Vec<(String, Node)> {
    items
        .into_iter()
        .enumerate()
        .filter_map(|(index, slot)| slot.map(|node| (index.to_string(), node)))
        .collect()
}

fn is_container(node: &Node) -> bool {
    matches!(node, Node::Arr(_) | Node::Obj(..))
}

/// qs's `utils.merge`: folds `source` into `target`, combining whatever does not fit into arrays.
fn merge(target: Node, source: Node, array_limit: f64) -> Node {
    // An empty string is falsy in JavaScript, and qs returns the target for a falsy source.
    if matches!(&source, Node::Str(text) if text.is_empty()) {
        return target;
    }

    // 1. A primitive source is appended, or used as a property name, or pairs up with a primitive target.
    let primitive = match &source {
        Node::Str(text) => Some(text.clone()),
        Node::Flag => Some("true".to_owned()),
        _ => None,
    };
    if let Some(name) = primitive {
        return match target {
            Node::Arr(mut items) => {
                let next_index = items.len();
                items.push(Some(source));
                if next_index as f64 > array_limit {
                    overflow_object(items)
                } else {
                    Node::Arr(items)
                }
            }
            Node::Obj(mut entries, max_index) => match max_index {
                Some(max) => {
                    let next = max + 1.0;
                    set(&mut entries, &number_key(next), source);
                    Node::Obj(entries, Some(next))
                }
                None => {
                    set(&mut entries, &name, Node::Flag);
                    Node::Obj(entries, None)
                }
            },
            other => Node::Arr(vec![Some(other), Some(source)]),
        };
    }

    // 2. A primitive target: the two become an array, unless the source is an overflow object,
    //    which is shifted by one to make room for the target.
    if !is_container(&target) {
        if let Node::Obj(entries, Some(max_index)) = source {
            let mut shifted = vec![("0".to_owned(), target)];
            for (key, value) in entries {
                let index = array_index(&key).map_or(f64::NAN, |number| number + 1.0);
                set(&mut shifted, &number_key(index), value);
            }
            return Node::Obj(shifted, Some(max_index + 1.0));
        }
        let mut combined = vec![Some(target)];
        match source {
            Node::Arr(items) => combined.extend(items),
            other => combined.push(Some(other)),
        }
        if combined.len() as f64 > array_limit {
            return overflow_object(combined);
        }
        return Node::Arr(combined);
    }

    // 3. Two containers.
    match (target, source) {
        (Node::Arr(mut target), Node::Arr(source)) => {
            for (index, slot) in source.into_iter().enumerate() {
                let Some(item) = slot else { continue };
                let occupied = index < target.len() && target[index].is_some();
                if !occupied {
                    if index >= target.len() {
                        target.resize_with(index + 1, || None);
                    }
                    target[index] = Some(item);
                    continue;
                }
                match target[index].take() {
                    Some(existing) if is_container(&existing) && is_container(&item) => {
                        target[index] = Some(merge(existing, item, array_limit));
                    }
                    // Otherwise the new value is appended and the old one stays where it was.
                    Some(existing) => {
                        target[index] = Some(existing);
                        target.push(Some(item));
                    }
                    None => {}
                }
            }
            Node::Arr(target)
        }
        (target, source) => {
            let (mut entries, mut max_index) = match target {
                Node::Arr(items) => (array_to_entries(items), None),
                Node::Obj(entries, max_index) => (entries, max_index),
                primitive => (vec![(String::new(), primitive)], None),
            };
            let (source_entries, source_max) = match source {
                Node::Arr(items) => (array_to_entries(items), None),
                Node::Obj(entries, max_index) => (entries, max_index),
                primitive => (vec![(String::new(), primitive)], None),
            };
            for (key, value) in source_entries {
                match entries.iter().position(|(name, _)| *name == key) {
                    Some(at) => {
                        let previous = std::mem::replace(&mut entries[at].1, Node::Flag);
                        entries[at].1 = merge(previous, value, array_limit);
                    }
                    None => entries.push((key.clone(), value)),
                }
                if source_max.is_some() && max_index.is_none() {
                    max_index = source_max;
                }
                if max_index.is_some() {
                    if let Some(number) = array_index(&key) {
                        if number > max_index.unwrap_or(-1.0) {
                            max_index = Some(number);
                        }
                    }
                }
            }
            Node::Obj(entries, max_index)
        }
    }
}

/// Removes the holes from every array.
fn compact(node: Node) -> Node {
    match node {
        Node::Arr(items) => Node::Arr(
            items
                .into_iter()
                .flatten()
                .map(|item| Some(compact(item)))
                .collect(),
        ),
        Node::Obj(entries, max_index) => Node::Obj(
            entries
                .into_iter()
                .map(|(key, value)| (key, compact(value)))
                .collect(),
            max_index,
        ),
        other => other,
    }
}

fn to_json(node: &Node) -> Value {
    match node {
        Node::Str(text) => Value::String(text.clone()),
        Node::Flag => Value::Bool(true),
        Node::Arr(items) => Value::Array(items.iter().flatten().map(to_json).collect()),
        Node::Obj(entries, _) => Value::Object(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), to_json(value)))
                .collect(),
        ),
    }
}
