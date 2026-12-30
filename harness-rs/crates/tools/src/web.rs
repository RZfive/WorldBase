//! 网络工具：web_search（多源搜索）、web_fetch 与 fetch_webpage（公开网页抓取）。

use super::{require_str, Tool, ToolServices};
use anyhow::Result;
use async_trait::async_trait;
use futures::future::join_all;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

mod search;
mod sources;
mod target;
#[cfg(test)]
use target::is_private_ip;
use target::{public_host, validate_public_target};

const MAX_FETCH_URLS: usize = 5;
const DEFAULT_FETCH_MAX_CHARS: usize = 12_000;
const ABSOLUTE_FETCH_MAX_CHARS: usize = 40_000;
const DEFAULT_FETCH_TIMEOUT_MS: u64 = 10_000;
const MAX_FETCH_TIMEOUT_MS: u64 = 30_000;
const MAX_FETCH_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const DEFAULT_SEARCH_LIMIT: usize = 6;
const MAX_SEARCH_LIMIT: usize = 10;
const MAX_AUTO_FETCH: usize = 5;
const SEARCH_CANDIDATE_FACTOR: usize = 3;
const BING_SEARCH_ENDPOINT: &str = "https://www.bing.com/search";
const DUCKDUCKGO_SEARCH_ENDPOINT: &str = "https://html.duckduckgo.com/html/";
const GITHUB_REPOSITORY_SEARCH_ENDPOINT: &str = "https://api.github.com/search/repositories";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct SearchLocaleProfile {
    bing_language: &'static str,
    bing_country: &'static str,
    duckduckgo_region: &'static str,
    accept_language: &'static str,
}

const DEFAULT_SEARCH_LOCALE: SearchLocaleProfile = SearchLocaleProfile {
    bing_language: "en-US",
    bing_country: "us",
    duckduckgo_region: "us-en",
    accept_language: "en-US,en;q=0.9",
};

fn detect_search_locale(query: &str) -> SearchLocaleProfile {
    let sample = query.trim();
    if sample
        .chars()
        .any(|character| ('\u{3040}'..='\u{30ff}').contains(&character))
    {
        return SearchLocaleProfile {
            bing_language: "ja-JP",
            bing_country: "jp",
            duckduckgo_region: "jp-jp",
            accept_language: "ja-JP,ja;q=0.9,en;q=0.7",
        };
    }
    if sample
        .chars()
        .any(|character| ('\u{ac00}'..='\u{d7af}').contains(&character))
    {
        return SearchLocaleProfile {
            bing_language: "ko-KR",
            bing_country: "kr",
            duckduckgo_region: "kr-kr",
            accept_language: "ko-KR,ko;q=0.9,en;q=0.7",
        };
    }
    if sample
        .chars()
        .any(|character| ('\u{4e00}'..='\u{9fff}').contains(&character))
    {
        return SearchLocaleProfile {
            bing_language: "zh-CN",
            bing_country: "cn",
            duckduckgo_region: "cn-zh",
            accept_language: "zh-CN,zh;q=0.9,en;q=0.7",
        };
    }
    if sample
        .to_lowercase()
        .chars()
        .any(|character| ('\u{0430}'..='\u{044f}').contains(&character) || character == '\u{0451}')
    {
        return SearchLocaleProfile {
            bing_language: "ru-RU",
            bing_country: "ru",
            duckduckgo_region: "ru-ru",
            accept_language: "ru-RU,ru;q=0.9,en;q=0.7",
        };
    }
    DEFAULT_SEARCH_LOCALE
}

/// 剥离 HTML 标签为纯文本（足够 LLM 阅读的最小处理）。
pub fn strip_html(html: &str) -> String {
    let chars = html.chars().collect::<Vec<_>>();
    let mut out = String::with_capacity(html.len());
    let mut hidden_tag: Option<&'static str> = None;
    let mut index = 0;
    while index < chars.len() {
        if chars[index] != '<' {
            if hidden_tag.is_none() {
                out.push(chars[index]);
            }
            index += 1;
            continue;
        }

        let Some(relative_end) = chars[index..]
            .iter()
            .position(|character| *character == '>')
        else {
            if hidden_tag.is_none() {
                out.extend(chars[index..].iter());
            }
            break;
        };
        let end = index + relative_end;
        let tag = chars[index..=end]
            .iter()
            .collect::<String>()
            .to_ascii_lowercase();
        if tag.starts_with("<script") {
            hidden_tag = Some("script");
        } else if tag.starts_with("<style") {
            hidden_tag = Some("style");
        } else if (tag.starts_with("</script") && hidden_tag == Some("script"))
            || (tag.starts_with("</style") && hidden_tag == Some("style"))
        {
            hidden_tag = None;
        }
        if hidden_tag.is_none() {
            out.push(' ');
        }
        index = end + 1;
    }
    decode_html_entities(&out)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn decode_html_entities(value: &str) -> String {
    let mut decoded = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find('&') {
        decoded.push_str(&rest[..start]);
        let entity_start = start + 1;
        // Bound lookahead for input such as a long unescaped query string.
        let Some(relative_end) = rest.as_bytes()[entity_start..]
            .iter()
            .take(13)
            .position(|&b| b == b';')
        else {
            decoded.push('&');
            rest = &rest[entity_start..];
            continue;
        };
        let entity_end = entity_start + relative_end;
        if rest[entity_start..entity_end].contains('&') {
            decoded.push('&');
            rest = &rest[entity_start..];
            continue;
        }
        let entity = &rest[entity_start..entity_end];
        let replacement = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => {
                entity[1..].parse::<u32>().ok().and_then(char::from_u32)
            }
            _ => None,
        };
        if let Some(character) = replacement {
            decoded.push(character);
        } else {
            decoded.push_str(&rest[start..=entity_end]);
        }
        rest = &rest[entity_end + 1..];
    }
    decoded.push_str(rest);
    decoded
}

pub struct WebSearchTool;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum SearchSource {
    Bing,
    DuckDuckGo,
    So360,
    YahooJp,
    Brave,
    GitHub,
}

impl SearchSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Bing => "bing",
            Self::DuckDuckGo => "duckduckgo",
            Self::GitHub => "github",
            Self::So360 => "so360",
            Self::YahooJp => "yahoo_jp",
            Self::Brave => "brave",
        }
    }

    fn from_str(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "bing" => Some(Self::Bing),
            "duckduckgo" => Some(Self::DuckDuckGo),
            "github" => Some(Self::GitHub),
            "so360" => Some(Self::So360),
            "yahoo_jp" => Some(Self::YahooJp),
            "brave" => Some(Self::Brave),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
struct SearchResultItem {
    rank: usize,
    title: String,
    url: String,
    snippet: String,
    source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    published_at: Option<String>,
}

#[derive(Clone, Debug)]
struct SearchCandidate {
    item: SearchResultItem,
    search_engine: SearchSource,
    score: i32,
    matched_terms: usize,
}

fn normalize_hostname(value: &str) -> String {
    let normalized = value
        .trim()
        .trim_end_matches('.')
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    normalized
        .strip_prefix("www.")
        .unwrap_or(&normalized)
        .to_string()
}

fn domain_name(value: &str) -> Option<String> {
    let raw = value
        .trim()
        .trim_start_matches("*.")
        .trim_start_matches('.');
    let url = if raw.contains("://") {
        reqwest::Url::parse(raw)
    } else {
        reqwest::Url::parse(&format!("https://{raw}"))
    }
    .ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let host = normalize_hostname(url.host_str()?);
    (!host.is_empty() && !host.contains('*')).then_some(host)
}

fn normalize_domain_filters(value: Option<&Value>) -> Result<Vec<String>> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(Vec::new());
    };
    let values = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Expected an array of domains"))?;
    let mut seen = HashSet::new();
    let mut domains = Vec::new();
    for entry in values {
        let domain = entry
            .as_str()
            .and_then(domain_name)
            .ok_or_else(|| anyhow::anyhow!("Invalid search domain filter"))?;
        if seen.insert(domain.clone()) {
            domains.push(domain);
        }
    }
    Ok(domains)
}

fn apply_site_operators(
    query: &str,
    allowed: &mut Vec<String>,
    blocked: &mut Vec<String>,
) -> Result<()> {
    let mut sites = Vec::new();
    for word in query.split_whitespace() {
        let lower = word.trim_matches(['(', ')']).to_ascii_lowercase();
        if let Some(domain) = lower.strip_prefix("site:").and_then(domain_name) {
            if !sites.contains(&domain) {
                sites.push(domain);
            }
        } else if let Some(domain) = lower.strip_prefix("-site:").and_then(domain_name) {
            if !blocked.contains(&domain) {
                blocked.push(domain);
            }
        }
    }
    if sites.is_empty() {
        return Ok(());
    }
    if allowed.is_empty() {
        *allowed = sites;
        return Ok(());
    }
    let mut intersection = Vec::new();
    for filter in allowed.iter() {
        for site in &sites {
            if matches_domain_filter(site, filter) {
                intersection.push(site.clone());
            } else if matches_domain_filter(filter, site) {
                intersection.push(filter.clone());
            }
        }
    }
    anyhow::ensure!(
        !intersection.is_empty(),
        "Query site: does not match allowed_domains"
    );
    *allowed = intersection;
    Ok(())
}

fn matches_domain_filter(hostname: &str, domain: &str) -> bool {
    let hostname = normalize_hostname(hostname);
    let domain = normalize_hostname(domain);
    hostname == domain || hostname.ends_with(&format!(".{domain}"))
}

fn is_technical_query(query: &str) -> bool {
    static TECH_QUERY: OnceLock<Regex> = OnceLock::new();
    TECH_QUERY.get_or_init(|| {
        Regex::new(r"(?i)(?:^|[^a-z0-9])(?:mcp|model context protocol|github|repo|repository|package|sdk|api|docs?|documentation|server|protocol|typescript|javascript|node|python|java|go|golang|rust|react|vue|release|changelog|library|tool)(?:$|[^a-z0-9])|开源|代码仓库")
            .expect("technical query regex")
    }).is_match(query)
}

fn is_site_operator(word: &str) -> bool {
    word.trim_start_matches(['(', '-'])
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("site:"))
}

const DOCUMENTATION_TERMS: &[&str] = &[
    "official",
    "docs",
    "documentation",
    "reference",
    "官方",
    "文档",
    "官方文档",
    "官网",
    "官方网站",
];

fn asks_for_documentation(query: &str) -> bool {
    query
        .split_whitespace()
        .filter(|w| !is_site_operator(w))
        .any(|word| DOCUMENTATION_TERMS.iter().any(|term| word.contains(term)))
}

fn build_search_terms(query: &str) -> Vec<String> {
    const STOP_WORDS: &[&str] = &[
        "a",
        "an",
        "and",
        "the",
        "for",
        "with",
        "from",
        "into",
        "about",
        "that",
        "this",
        "those",
        "these",
        "public",
        "list",
        "testing",
        "test",
        "latest",
        "current",
        "official",
        "available",
        "how",
        "to",
        "what",
        "is",
        "in",
        "of",
        "on",
        "at",
        "by",
        "as",
        "or",
        "are",
        "can",
        "do",
        "does",
        "where",
        "when",
    ];
    static TOKENS: OnceLock<Regex> = OnceLock::new();
    let tokens = TOKENS
        .get_or_init(|| Regex::new(r"c\+\+|[cf]#|[\p{Han}]+|[\p{L}\p{N}--\p{Han}]+").unwrap());
    let lower = query.to_lowercase();
    let mut terms = Vec::new();
    let mut fallback_term = None;
    for word in lower.split_whitespace().filter(|w| !is_site_operator(w)) {
        for token in tokens.find_iter(word) {
            let term = token.as_str();
            fallback_term.get_or_insert(term);
            // "Python 教程 — Python 文档" must not match "Python pathlib
            // 官方文档" just because both are documentation about Python.
            if term.chars().count() < 2
                || STOP_WORDS.contains(&term)
                || DOCUMENTATION_TERMS.contains(&term)
            {
                continue;
            }
            // Match unspaced Chinese across title and snippet, even if the two
            // halves are separated or the provider highlighted part of a word.
            let pieces = if term.chars().any(|c| ('\u{3400}'..='\u{9fff}').contains(&c)) {
                term.chars()
                    .take(24)
                    .collect::<Vec<_>>()
                    .windows(2)
                    .map(|pair| pair.iter().collect::<String>())
                    .collect::<Vec<_>>()
            } else {
                vec![term.to_owned()]
            };
            for piece in pieces {
                if !terms.contains(&piece) {
                    terms.push(piece);
                }
                if terms.len() >= 24 {
                    return terms;
                }
            }
        }
    }
    if terms.is_empty() {
        if let Some(term) = fallback_term {
            terms.push(term.to_owned());
        }
    }
    terms
}

fn build_search_query_variants(query: &str) -> Vec<String> {
    static MCP: OnceLock<Regex> = OnceLock::new();
    let mut variants = vec![query.trim().to_string()];
    let mcp = MCP.get_or_init(|| Regex::new(r"(?i)\bmcp\b").expect("MCP regex"));
    if mcp.is_match(query)
        && !query
            .to_ascii_lowercase()
            .contains("model context protocol")
    {
        variants.push(
            mcp.replace_all(query, "Model Context Protocol")
                .into_owned(),
        );
    }
    variants.retain(|variant| !variant.is_empty());
    variants.dedup();
    variants.truncate(2);
    variants
}

fn resolve_search_sources(value: Option<&Value>, query: &str) -> Result<(Vec<SearchSource>, bool)> {
    let mut sources = Vec::new();
    if let Some(value) = value.filter(|v| !v.is_null()) {
        let requested = value
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("Expected an array of web_search sources"))?;
        for name in requested {
            let source = name
                .as_str()
                .and_then(SearchSource::from_str)
                .ok_or_else(|| anyhow::anyhow!("Unsupported web_search source"))?;
            if !sources.contains(&source) {
                sources.push(source);
            }
        }
    }
    if !sources.is_empty() {
        return Ok((sources, false));
    }
    sources.extend([SearchSource::Bing, SearchSource::DuckDuckGo]);
    if is_technical_query(query) {
        sources.push(SearchSource::GitHub);
    }
    Ok((sources, true))
}

fn unwrap_duckduckgo_url(raw_href: &str) -> String {
    let decoded = decode_html_entities(raw_href).trim().to_string();
    if decoded.is_empty() {
        return decoded;
    }
    let absolute = if decoded.starts_with("//") {
        format!("https:{decoded}")
    } else if decoded.starts_with("/l/") {
        format!("https://duckduckgo.com{decoded}")
    } else {
        decoded
    };
    let parsed = reqwest::Url::parse(&absolute);
    match parsed {
        Ok(parsed)
            if matches_domain_filter(parsed.host_str().unwrap_or_default(), "duckduckgo.com")
                && parsed.path().starts_with("/l/") =>
        {
            parsed
                .query_pairs()
                .find(|(key, _)| key == "uddg")
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default()
        }
        Ok(parsed) => parsed.to_string(),
        Err(_) => String::new(),
    }
}

fn validate_search_url(
    raw_url: &str,
    allowed_domains: &[String],
    blocked_domains: &[String],
) -> Option<reqwest::Url> {
    let parsed = reqwest::Url::parse(raw_url).ok()?;
    let hostname = public_host(&parsed).ok()?;
    if blocked_domains
        .iter()
        .any(|domain| matches_domain_filter(hostname, domain))
    {
        return None;
    }
    if !allowed_domains.is_empty()
        && !allowed_domains
            .iter()
            .any(|domain| matches_domain_filter(hostname, domain))
    {
        return None;
    }
    Some(parsed)
}

fn canonical_result_key(url: &str) -> String {
    let Ok(mut parsed) = reqwest::Url::parse(url) else {
        return url.to_string();
    };
    parsed.set_fragment(None);
    if let Some(query) = parsed.query() {
        let kept = query
            .split('&')
            .filter(|pair| {
                let key = pair
                    .split('=')
                    .next()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                !key.starts_with("utm_") && !matches!(key.as_str(), "gclid" | "fbclid" | "msclkid")
            })
            .collect::<Vec<_>>()
            .join("&");
        parsed.set_query((!kept.is_empty()).then_some(kept.as_str()));
    }
    parsed.into()
}

fn term_matches(text: &str, term: &str) -> bool {
    // "go" should not match "google" or "ago" solely via a substring.
    if term.len() > 2 || !term.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return text.contains(term);
    }
    text.match_indices(term).any(|(at, _)| {
        let bytes = text.as_bytes();
        (at == 0 || !bytes[at - 1].is_ascii_alphanumeric())
            && !bytes
                .get(at + term.len())
                .is_some_and(u8::is_ascii_alphanumeric)
    })
}

fn score_search_candidate(
    item: &SearchResultItem,
    query: &str,
    terms: &[String],
    technical_query: bool,
) -> (i32, usize) {
    let title = item.title.to_lowercase();
    let snippet = item.snippet.to_lowercase();
    let url = item.url.to_lowercase();
    let source = item.source.to_lowercase();
    let normalized_query = query.trim().to_lowercase();
    // Retain some provider ranking signal for official pages whose concise
    // titles do not repeat the user's entire question.
    let mut score = match item.rank {
        1 => 10,
        2 => 6,
        3..=5 => 3,
        _ => 0,
    };
    let mut matched_terms = 0;
    if !normalized_query.is_empty()
        && (title.contains(&normalized_query)
            || snippet.contains(&normalized_query)
            || url.contains(&normalized_query))
    {
        score += 14;
    }
    let locale = detect_search_locale(query).bing_language;
    let result_locale = detect_search_locale(&format!("{title} {snippet}")).bing_language;
    if locale != result_locale && result_locale != "en-US" {
        score -= 18;
    }
    if locale == "zh-CN" {
        if result_locale == "zh-CN" {
            score += 5;
        }
        let name = title
            .split(['-', '|', '·'])
            .next()
            .unwrap_or_default()
            .trim();
        if name.chars().count() >= 3 && normalized_query.starts_with(name) {
            score += 12;
        }
        if source.ends_with(".edu.cn") || source.ends_with(".gov.cn") || title.contains("官方网站")
        {
            score += 10;
        }
    }
    if asks_for_documentation(&normalized_query)
        && (source.starts_with("docs.")
            || source.starts_with("doc.")
            || source.starts_with("developer.")
            || url.contains("/docs/"))
    {
        score += 14;
    }
    for term in terms {
        if term_matches(&title, term) {
            score += 7;
            matched_terms += 1;
        } else if term_matches(&url, term) {
            score += 5;
            matched_terms += 1;
        } else if term_matches(&snippet, term) {
            score += 4;
            matched_terms += 1;
        }
    }
    const DOC_HINTS: &[&str] = &[
        "doc",
        "developer",
        "api",
        "reference",
        "guide",
        "readme",
        "github",
        "npmjs",
        "pypi",
        "modelcontextprotocol",
        "readthedocs",
        "mozilla",
        "microsoft",
        "openai",
        "anthropic",
    ];
    if technical_query
        && DOC_HINTS
            .iter()
            .any(|hint| source.contains(hint) || url.contains(hint) || title.contains(hint))
    {
        score += 4;
    }
    if source == "github.com" && normalized_query.contains("github") {
        score += 5;
    }
    const LOW_SIGNAL_HINTS: &[&str] = &[
        "sign in",
        "login",
        "store",
        "shop",
        "buy",
        "cart",
        "product",
        "iphone",
        "store locator",
        "training support",
        "certification",
        "account",
    ];
    if LOW_SIGNAL_HINTS.iter().any(|hint| {
        !normalized_query.contains(hint) && (title.contains(hint) || url.contains(hint))
    }) {
        score -= 8;
    }
    if terms.len() >= 3 && matched_terms <= 1 {
        score -= 6;
    }
    (score, matched_terms)
}

fn rerank_search_results(
    candidates: Vec<SearchCandidate>,
    query: &str,
    limit: usize,
) -> Vec<SearchResultItem> {
    let wants_docs = asks_for_documentation(&query.to_lowercase());
    let variants = build_search_query_variants(query)
        .into_iter()
        .map(|variant| (build_search_terms(&variant), variant))
        .collect::<Vec<_>>();
    let technical_query = is_technical_query(query);
    // Keep first-seen order while deduplicating. JavaScript's Map preserves
    // insertion order and its stable sort uses that order for complete ties;
    // using HashMap values directly would make equal-score results random.
    let mut positions: HashMap<String, usize> = HashMap::new();
    let mut deduped: Vec<SearchCandidate> = Vec::new();
    for mut candidate in candidates {
        // Score each variant separately. An acronym alone can be a perfect
        // match, while a generic word in its expansion is insufficient.
        let Some((score, matched_terms)) = variants
            .iter()
            .filter_map(|(terms, variant)| {
                let score =
                    score_search_candidate(&candidate.item, variant, terms, technical_query);
                let required = match terms.len() {
                    0 => 0,
                    1 => 1,
                    2 if !wants_docs => 1,
                    _ => 2,
                };
                (score.1 >= required).then_some(score)
            })
            .max()
        else {
            continue;
        };
        candidate.score = score;
        candidate.matched_terms = matched_terms;
        let key = canonical_result_key(&candidate.item.url);
        if let Some(index) = positions.get(&key).copied() {
            if candidate.score > deduped[index].score {
                deduped[index] = candidate;
            }
        } else {
            positions.insert(key, deduped.len());
            deduped.push(candidate);
        }
    }
    let mut all = deduped;
    all.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then_with(|| right.matched_terms.cmp(&left.matched_terms))
            .then_with(|| left.item.rank.cmp(&right.item.rank))
            .then_with(|| {
                (left.search_engine == SearchSource::GitHub)
                    .cmp(&(right.search_engine == SearchSource::GitHub))
            })
    });
    let mut ranked = Vec::new();
    let mut deferred = Vec::new();
    let mut per_host: HashMap<String, usize> = HashMap::new();
    for candidate in all {
        // Avoid filling the first page with mirrors from the same host. Keep
        // them for site-restricted searches and when no alternatives exist.
        let count = per_host.entry(candidate.item.source.clone()).or_default();
        if *count >= 2 {
            deferred.push(candidate);
        } else {
            *count += 1;
            ranked.push(candidate);
        }
        if ranked.len() == limit {
            break;
        }
    }
    ranked.extend(
        deferred
            .into_iter()
            .take(limit.saturating_sub(ranked.len())),
    );
    ranked
        .into_iter()
        .enumerate()
        .map(|(index, mut candidate)| {
            candidate.item.rank = index + 1;
            candidate.item
        })
        .collect()
}

#[async_trait]
impl Tool for WebSearchTool {
    fn name(&self) -> &str {
        "web_search"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "Search the public web from this device. Omit sources for automatic failover. Use allowed_domains to target specific sites. Use relevant results even if individual search providers report errors."
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Search query describing the topic you need to find." },
                "limit": { "type": "integer", "description": "Maximum number of search results to return. Default 6, maximum 10." },
                "sources": {
                    "type": "array",
                    "description": "Restrict requests to these sources. Omit for automatic selection and fallback.",
                    "items": { "type": "string", "enum": ["bing", "duckduckgo", "github", "so360", "yahoo_jp", "brave"] }
                },
                "allowed_domains": {
                    "type": "array",
                    "description": "Optional allowlist of result domains. Only results from these domains or their subdomains will be returned.",
                    "items": { "type": "string" }
                },
                "blocked_domains": {
                    "type": "array",
                    "description": "Optional blocklist of result domains. Results from these domains or their subdomains will be excluded.",
                    "items": { "type": "string" }
                },
                "auto_fetch_top_n": {
                    "type": "integer",
                    "description": "Automatically fetch the top N result pages after searching. Optional. Maximum 5."
                },
                "fetch_max_chars": {
                    "type": "integer",
                    "description": "When auto_fetch_top_n is used, maximum characters to return per fetched page. Default 12000, maximum 40000."
                },
                "fetch_timeout_ms": {
                    "type": "integer",
                    "description": "When auto_fetch_top_n is used, per-page fetch timeout in milliseconds. Default 10000, maximum 30000."
                }
            },
            "required": ["query"]
        })
    }
    async fn execute(&self, input: Value, _services: &ToolServices) -> Result<Value> {
        let query = require_str(&input, "query")?.trim();
        anyhow::ensure!(!query.is_empty(), "web_search requires a non-empty query");
        let numeric_arg = |name: &str, default: f64| {
            input
                .get(name)
                .and_then(|value| {
                    value
                        .as_f64()
                        .or_else(|| value.as_str().and_then(|value| value.parse::<f64>().ok()))
                })
                .filter(|value| value.is_finite() && *value != 0.0)
                .unwrap_or(default)
        };
        let limit = numeric_arg("limit", DEFAULT_SEARCH_LIMIT as f64)
            .clamp(1.0, MAX_SEARCH_LIMIT as f64) as usize;
        let (sources, automatic) = resolve_search_sources(input.get("sources"), query)?;
        let mut allowed_domains = normalize_domain_filters(input.get("allowed_domains"))?;
        let mut blocked_domains = normalize_domain_filters(input.get("blocked_domains"))?;
        anyhow::ensure!(
            allowed_domains.is_empty() || blocked_domains.is_empty(),
            "web_search cannot use allowed_domains and blocked_domains in the same request"
        );
        apply_site_operators(query, &mut allowed_domains, &mut blocked_domains)?;
        let auto_fetch_top_n = numeric_arg("auto_fetch_top_n", 0.0)
            .clamp(0.0, MAX_AUTO_FETCH.min(limit) as f64) as usize;
        let fetch_max_chars = numeric_arg("fetch_max_chars", DEFAULT_FETCH_MAX_CHARS as f64)
            .clamp(500.0, ABSOLUTE_FETCH_MAX_CHARS as f64) as usize;
        let fetch_timeout_ms = numeric_arg("fetch_timeout_ms", DEFAULT_FETCH_TIMEOUT_MS as f64)
            .clamp(1_000.0, MAX_FETCH_TIMEOUT_MS as f64) as u64;
        let query_variants = build_search_query_variants(query);
        let search::Report {
            sources,
            errors: source_errors,
            results,
        } = search::SearchPlan {
            query,
            variants: &query_variants,
            limit,
            allowed: &allowed_domains,
            blocked: &blocked_domains,
            primary: sources,
            automatic,
        }
        .run()
        .await?;
        // At most MAX_AUTO_FETCH independent pages; preserve the search order.
        let fetched_results = join_all(results.iter().take(auto_fetch_top_n).map(|result| {
            fetch_public_webpage(
                &result.url,
                Some(query),
                fetch_max_chars,
                fetch_timeout_ms,
                &allowed_domains,
                &blocked_domains,
            )
        }))
        .await;

        let mut output = Map::new();
        output.insert("query".into(), json!(query));
        output.insert(
            "engine".into(),
            json!(sources
                .iter()
                .map(|source| source.as_str())
                .collect::<Vec<_>>()
                .join(" + ")),
        );
        output.insert(
            "sources_used".into(),
            json!(sources
                .iter()
                .map(|source| source.as_str())
                .collect::<Vec<_>>()),
        );
        if query_variants.len() > 1 {
            output.insert("query_variants".into(), json!(query_variants));
        }
        output.insert("results".into(), serde_json::to_value(&results)?);
        if !source_errors.is_empty() {
            output.insert("source_errors".into(), json!(source_errors));
        }
        if !fetched_results.is_empty() {
            output.insert("auto_fetched_count".into(), json!(fetched_results.len()));
            output.insert("fetched_results".into(), json!(fetched_results));
        }
        output.insert(
            "fetched_at".into(),
            json!(worldbase_protocol::event::now_rfc3339()),
        );
        let mut output_value = Value::Object(output);
        classify_search_access(&mut output_value, sources.len(), source_errors.len());
        Ok(output_value)
    }
}

pub struct WebFetchTool;

#[async_trait]
impl Tool for WebFetchTool {
    fn name(&self) -> &str {
        "web_fetch"
    }
    fn description(&self) -> &str {
        "Fetch a public webpage and extract readable text. Blocks localhost and private-network targets."
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "url": { "type": "string", "description": "One public http(s) URL to fetch." },
                "query": { "type": "string", "description": "Optional topic or text to focus on." },
                "max_chars": { "type": "integer", "description": "Maximum characters to return. Default 12000, maximum 40000." },
                "timeout_ms": { "type": "integer", "description": "Request timeout in milliseconds. Default 10000, maximum 30000." }
            },
            "required": ["url"]
        })
    }
    async fn execute(&self, input: Value, _services: &ToolServices) -> Result<Value> {
        let url = require_str(&input, "url")?.trim().to_string();
        let query = input
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let max_chars = input
            .get("max_chars")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_FETCH_MAX_CHARS as u64)
            .clamp(500, ABSOLUTE_FETCH_MAX_CHARS as u64) as usize;
        let timeout_ms = input
            .get("timeout_ms")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS)
            .clamp(1_000, MAX_FETCH_TIMEOUT_MS);

        let result = fetch_public_webpage(&url, query, max_chars, timeout_ms, &[], &[]).await;

        // `web_fetch` predates the Electron-compatible `fetch_webpage` tool.
        // Keep its compact fields for persisted/mobile callers while exposing
        // the complete result object for newer clients.
        let content_type = result
            .get("content_type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let text = result
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut output = result.as_object().cloned().unwrap_or_default();
        output.insert("url".into(), json!(url));
        output.insert("content_type".into(), json!(content_type));
        output.insert("text".into(), json!(text));
        Ok(Value::Object(output))
    }
}

/// Electron-compatible batched webpage fetcher. This is intentionally a
/// separate tool instead of an alias to `web_fetch`: the public Electron
/// contract accepts `urls[]` and returns one independent result per URL.
pub struct FetchWebpageTool;

fn char_count(value: &str) -> usize {
    value.chars().count()
}

fn truncate_chars(value: &str, limit: usize) -> (String, bool) {
    if char_count(value) <= limit {
        return (value.to_string(), false);
    }
    let mut text = value.chars().take(limit).collect::<String>();
    text.push_str("\n\n...[truncated]...");
    (text, true)
}

fn format_fetched_content(
    source: &str,
    max_chars: usize,
    query: Option<&str>,
) -> (String, bool, &'static str, Vec<String>) {
    let terms = query.map(build_search_terms).unwrap_or_default();
    let mut snippets = Vec::new();
    if !terms.is_empty() {
        for block in source
            .split(['\n', '.', '。', '!', '！', '?', '？'])
            .map(str::trim)
            .filter(|block| !block.is_empty())
        {
            let lower = block.to_lowercase();
            if terms.iter().any(|term| term_matches(&lower, term)) {
                let (snippet, _) = truncate_chars(block, 500);
                if !snippets.contains(&snippet) {
                    snippets.push(snippet);
                }
            }
            if snippets.len() == 5 {
                break;
            }
        }
    }
    if !snippets.is_empty() {
        let merged = snippets.join("\n\n---\n\n");
        let (content, truncated) = truncate_chars(&merged, max_chars);
        return (content, truncated, "query_snippets", snippets);
    }
    let (content, truncated) = truncate_chars(source, max_chars);
    (content, truncated, "leading_text", Vec::new())
}

fn extract_html_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let content_start = start + lower[start..].find('>')? + 1;
    let end = content_start + lower[content_start..].find("</title>")?;
    let title = strip_html(&html[content_start..end]);
    (!title.is_empty()).then_some(title)
}

fn extract_html_description(html: &str) -> Option<String> {
    static DESCRIPTION_NAME: OnceLock<Regex> = OnceLock::new();
    static DESCRIPTION_PROPERTY: OnceLock<Regex> = OnceLock::new();
    static DESCRIPTION_NAME_REVERSED: OnceLock<Regex> = OnceLock::new();
    static DESCRIPTION_PROPERTY_REVERSED: OnceLock<Regex> = OnceLock::new();
    let patterns = [
        DESCRIPTION_NAME.get_or_init(|| {
            Regex::new(r#"(?is)<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>"#)
                .expect("description meta regex")
        }),
        DESCRIPTION_PROPERTY.get_or_init(|| {
            Regex::new(r#"(?is)<meta\b[^>]*\bproperty\s*=\s*["']og:description["'][^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>"#)
                .expect("og description meta regex")
        }),
        DESCRIPTION_NAME_REVERSED.get_or_init(|| {
            Regex::new(r#"(?is)<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']description["'][^>]*>"#)
                .expect("reversed description meta regex")
        }),
        DESCRIPTION_PROPERTY_REVERSED.get_or_init(|| {
            Regex::new(r#"(?is)<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bproperty\s*=\s*["']og:description["'][^>]*>"#)
                .expect("reversed og description meta regex")
        }),
    ];
    for pattern in patterns {
        if let Some(value) = pattern
            .captures(html)
            .and_then(|captures| captures.get(1))
            .map(|value| decode_html_entities(value.as_str()).trim().to_string())
            .filter(|value| !value.is_empty())
        {
            return Some(value);
        }
    }
    None
}

fn extract_primary_html(html: &str, source_url: Option<&str>) -> String {
    let hostname = source_url
        .and_then(|url| reqwest::Url::parse(url).ok())
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default();
    if hostname == "github.com" {
        static GITHUB_ARTICLE: OnceLock<Regex> = OnceLock::new();
        if let Some(article) = GITHUB_ARTICLE
            .get_or_init(|| {
                Regex::new(r#"(?is)<article\b[^>]*\bclass\s*=\s*["'][^"']*markdown-body[^"']*["'][^>]*>.*?</article>"#)
                    .expect("github article regex")
            })
            .find(html)
        {
            return article.as_str().to_string();
        }
    }

    static FOCUSED_BLOCK: OnceLock<Regex> = OnceLock::new();
    FOCUSED_BLOCK
        .get_or_init(|| {
            Regex::new(r#"(?is)<(?:main|article)\b[^>]*>.*?</(?:main|article)>"#)
                .expect("focused HTML regex")
        })
        .find(html)
        .map(|value| value.as_str().to_string())
        .unwrap_or_else(|| html.to_string())
}

fn html_fragment_to_text(html: &str) -> String {
    static COMMENTS: OnceLock<Regex> = OnceLock::new();
    static NOISE: OnceLock<Regex> = OnceLock::new();
    static PRE: OnceLock<Regex> = OnceLock::new();
    static CODE: OnceLock<Regex> = OnceLock::new();
    static BLOCK_END: OnceLock<Regex> = OnceLock::new();
    static LIST_ITEM: OnceLock<Regex> = OnceLock::new();
    static TAGS: OnceLock<Regex> = OnceLock::new();

    let value = COMMENTS
        .get_or_init(|| Regex::new(r"(?is)<!--.*?-->").expect("HTML comment regex"))
        .replace_all(html, " ");
    let value = NOISE
        .get_or_init(|| {
            Regex::new(r"(?is)<(?:script|style|noscript|template|svg|canvas|nav|footer|header|aside|form|dialog)\b[^>]*>.*?</(?:script|style|noscript|template|svg|canvas|nav|footer|header|aside|form|dialog)>")
                .expect("HTML noise regex")
        })
        .replace_all(&value, " ");
    let value = PRE
        .get_or_init(|| Regex::new(r"(?is)<pre\b[^>]*>(.*?)</pre>").expect("HTML pre regex"))
        .replace_all(&value, |captures: &regex::Captures<'_>| {
            format!(
                "\n\n{}\n\n",
                strip_html(
                    captures
                        .get(1)
                        .map(|value| value.as_str())
                        .unwrap_or_default()
                )
            )
        });
    let value = CODE
        .get_or_init(|| Regex::new(r"(?is)<code\b[^>]*>(.*?)</code>").expect("HTML code regex"))
        .replace_all(&value, |captures: &regex::Captures<'_>| {
            format!(
                " {} ",
                strip_html(
                    captures
                        .get(1)
                        .map(|value| value.as_str())
                        .unwrap_or_default()
                )
            )
        });
    let value = BLOCK_END
        .get_or_init(|| {
            Regex::new(r"(?is)</(?:br|p|div|section|article|li|ul|ol|tr|table|h[1-6]|main|header|footer|aside)\s*>")
                .expect("HTML block-end regex")
        })
        .replace_all(&value, "\n");
    let value = LIST_ITEM
        .get_or_init(|| Regex::new(r"(?is)<li\b[^>]*>").expect("HTML list-item regex"))
        .replace_all(&value, "\n- ");
    let value = TAGS
        .get_or_init(|| Regex::new(r"(?is)<[^>]+>").expect("HTML tags regex"))
        .replace_all(&value, " ");

    decode_html_entities(&value)
        .replace('\r', "")
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract_readable_html(
    html: &str,
    source_url: Option<&str>,
) -> (Option<String>, Option<String>, String) {
    let focused_html = extract_primary_html(html, source_url);
    let focused_text = html_fragment_to_text(&focused_html);
    let fallback_text = if focused_html == html {
        focused_text.clone()
    } else {
        html_fragment_to_text(html)
    };
    let minimum = 400.min(fallback_text.chars().count());
    let text = if focused_text.chars().count() >= minimum {
        focused_text
    } else {
        fallback_text
    };
    (
        extract_html_title(html),
        extract_html_description(html),
        text,
    )
}

async fn response_body_limited(response: &mut reqwest::Response) -> Result<Vec<u8>> {
    if let Some(content_length) = response.content_length() {
        anyhow::ensure!(
            content_length <= MAX_FETCH_RESPONSE_BYTES as u64,
            "Response too large: {content_length} bytes (max {MAX_FETCH_RESPONSE_BYTES})"
        );
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        anyhow::ensure!(
            body.len().saturating_add(chunk.len()) <= MAX_FETCH_RESPONSE_BYTES,
            "Response body exceeded {MAX_FETCH_RESPONSE_BYTES} bytes"
        );
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

async fn fetch_public_webpage(
    raw_url: &str,
    query: Option<&str>,
    max_chars: usize,
    timeout_ms: u64,
    allowed_domains: &[String],
    blocked_domains: &[String],
) -> Value {
    // The budget includes DNS checks, redirects and body reads, not just headers.
    let mut result = tokio::time::timeout(
        std::time::Duration::from_millis(timeout_ms),
        fetch_page(raw_url, query, max_chars, allowed_domains, blocked_domains),
    )
    .await
    .unwrap_or_else(|_| {
        json!({
            "url": raw_url, "ok": false, "content": "", "truncated": false,
            "fetched_at": worldbase_protocol::event::now_rfc3339(),
            "error": format!("request timed out after {timeout_ms}ms"),
        })
    });
    classify_fetch_access(&mut result);
    result
}

async fn fetch_page(
    raw_url: &str,
    query: Option<&str>,
    max_chars: usize,
    allowed_domains: &[String],
    blocked_domains: &[String],
) -> Value {
    let fetched_at = worldbase_protocol::event::now_rfc3339();
    let failure = |error: String| {
        json!({
            "url": raw_url,
            "ok": false,
            "content": "",
            "truncated": false,
            "fetched_at": fetched_at,
            "error": error,
        })
    };
    let mut current = match reqwest::Url::parse(raw_url) {
        Ok(url) => url,
        Err(_) => return failure("Invalid URL".into()),
    };

    for redirect_count in 0..=MAX_REDIRECTS {
        if (!allowed_domains.is_empty() || !blocked_domains.is_empty())
            && validate_search_url(current.as_str(), allowed_domains, blocked_domains).is_none()
        {
            return failure("Blocked target host by search domain filter".into());
        }
        let addresses = match validate_public_target(&current).await {
            Ok(addresses) => addresses,
            Err(error) => return failure(error.to_string()),
        };
        // Pin DNS for this hop; keep the original hostname for TLS verification.
        let client = match reqwest::Client::builder()
            .user_agent("WorldBase AI Agent/1.0")
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(current.host_str().unwrap_or_default(), &addresses)
            .build()
        {
            Ok(client) => client,
            Err(error) => return failure(error.to_string()),
        };
        let request = client
            .get(current.clone())
            .header(
                reqwest::header::ACCEPT,
                "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,text/*;q=0.8,*/*;q=0.2",
            )
            .header(
                reqwest::header::ACCEPT_LANGUAGE,
                query
                    .map(detect_search_locale)
                    .unwrap_or(DEFAULT_SEARCH_LOCALE)
                    .accept_language,
            );
        let mut response = match request.send().await {
            Ok(response) => response,
            Err(error) => return failure(error.to_string()),
        };

        if response.status().is_redirection() {
            if redirect_count == MAX_REDIRECTS {
                return failure("Too many redirects".into());
            }
            let Some(location) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
            else {
                return failure("Redirect response did not include a Location header".into());
            };
            current = match current.join(location) {
                Ok(url) => url,
                Err(error) => return failure(format!("Invalid redirect URL: {error}")),
            };
            continue;
        }

        let status = response.status();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let body = match response_body_limited(&mut response).await {
            Ok(body) => body,
            Err(error) => return failure(error.to_string()),
        };
        let response_text = String::from_utf8_lossy(&body).into_owned();
        let (title, description, source_text) =
            if content_type.contains("html") || content_type.contains("xml") {
                extract_readable_html(&response_text, Some(current.as_str()))
            } else if content_type.contains("json") {
                let pretty = serde_json::from_str::<Value>(&response_text)
                    .ok()
                    .and_then(|value| serde_json::to_string_pretty(&value).ok())
                    .unwrap_or(response_text);
                (None, None, pretty)
            } else if content_type.contains("text") || content_type.is_empty() {
                (None, None, response_text)
            } else {
                return json!({
                    "url": raw_url,
                    "final_url": current.as_str(),
                    "ok": false,
                    "status": status.as_u16(),
                    "status_text": status.canonical_reason().unwrap_or_default(),
                    "content_type": content_type,
                    "content": "",
                    "truncated": false,
                    "fetched_at": fetched_at,
                    "error": format!("Unsupported content type: {content_type}"),
                });
            };
        let (content, truncated, strategy, snippets) =
            format_fetched_content(&source_text, max_chars, query);
        return json!({
            "url": raw_url,
            "final_url": current.as_str(),
            "ok": status.is_success(),
            "status": status.as_u16(),
            "status_text": status.canonical_reason().unwrap_or_default(),
            "content_type": if content_type.is_empty() { Value::Null } else { json!(content_type) },
            "title": title,
            "description": description,
            "content": content,
            "excerpt_strategy": strategy,
            "source_chars": char_count(&source_text),
            "query_snippets": if snippets.is_empty() { Value::Null } else { json!(snippets) },
            "query_match_count": if snippets.is_empty() { Value::Null } else { json!(snippets.len()) },
            "truncated": truncated,
            "fetched_at": fetched_at,
            "error": if status.is_success() {
                Value::Null
            } else {
                json!(format!("HTTP {} {}", status.as_u16(), status.canonical_reason().unwrap_or_default()))
            },
        });
    }
    failure("Too many redirects".into())
}

/// Anti-bot / paywall challenge fingerprints scanned in the page title and the
/// leading content. Kept conservative: markers only escalate a result to
/// `blocked` when the fetch already looks unusable (non-2xx, or a thin
/// HTML shell), so an article *mentioning* captchas is never misclassified.
const CHALLENGE_MARKERS: &[&str] = &[
    "captcha",
    "challenge-platform",
    "cf-challenge",
    "cf_chl_opt",
    "checking your browser",
    "verify you are human",
    "verify you are a human",
    "just a moment",
    "ddos protection",
    "datadome",
    "perimeterx",
    "hcaptcha",
    "recaptcha",
    "access denied",
    "unusual traffic",
    "人机验证",
    "请完成验证",
    "安全验证",
];

/// Pages whose extracted text is shorter than this are treated as JS-only
/// shells (the interesting content is rendered client-side).
const THIN_CONTENT_CHARS: usize = 200;
/// How many characters of content participate in challenge-marker scanning.
const CHALLENGE_SCAN_CHARS: usize = 4_000;

/// Error substrings produced by `validate_public_target` and URL parsing.
/// Those targets are rejected on purpose; the workspace-browser fallback must
/// never be suggested for them, or the app browser would become an SSRF proxy.
const POLICY_ERROR_MARKERS: &[&str] = &[
    "blocked target host",
    "only http and https",
    "url has no host",
    "invalid url",
];

fn contains_marker(haystack: &str, markers: &[&str]) -> bool {
    let lower = haystack.to_ascii_lowercase();
    markers.iter().any(|marker| lower.contains(marker))
}

/// Annotate one `fetch_public_webpage` result with an access classification
/// plus, when the static fetch cannot serve the model, a hint to retry through
/// the built-in workspace browser. Fields are additive: `ok`/`content`
/// semantics stay untouched, so existing callers keep working.
///
/// - `access: "ok"` — static fetch succeeded and produced usable text.
/// - `access: "degraded"` — fetched, but the page is probably a JS shell;
///   the browser may see much more content.
/// - `access: "blocked"` — HTTP-level block, anti-bot challenge, timeout, or
///   every search source failed; retrying the same static request is futile.
fn classify_fetch_access(result: &mut Value) {
    let Some(object) = result.as_object_mut() else {
        return;
    };
    let ok = object.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let status = object.get("status").and_then(Value::as_u64).unwrap_or(0);
    let error = object
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let content = object
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let content_type = object
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or_default();

    let scan_end = content
        .char_indices()
        .nth(CHALLENGE_SCAN_CHARS)
        .map(|(index, _)| index)
        .unwrap_or(content.len());
    let challenge_haystack = format!("{title}\n{}", &content[..scan_end]);
    let has_challenge_marker = contains_marker(&challenge_haystack, CHALLENGE_MARKERS);
    let blocked_status = matches!(status, 401 | 403 | 429 | 503);
    // A short matching excerpt does not imply that the original page was empty.
    let source_chars = object
        .get("source_chars")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| char_count(content) as u64);
    let thin_html = source_chars < THIN_CONTENT_CHARS as u64
        && (content_type.is_empty() || content_type.contains("html"));

    let (access, reason, signals) = if ok {
        if thin_html && has_challenge_marker {
            ("blocked", "challenge", vec!["challenge_marker"])
        } else if thin_html {
            ("degraded", "thin_content", vec!["thin_content"])
        } else {
            ("ok", "", Vec::new())
        }
    } else if blocked_status {
        if has_challenge_marker {
            (
                "blocked",
                "challenge",
                vec!["http_status", "challenge_marker"],
            )
        } else {
            ("blocked", "http_blocked", vec!["http_status"])
        }
    } else if has_challenge_marker {
        ("blocked", "challenge", vec!["challenge_marker"])
    } else if error.to_ascii_lowercase().contains("timed out") {
        ("blocked", "timeout", vec!["timeout"])
    } else if contains_marker(&error, POLICY_ERROR_MARKERS) {
        ("blocked", "policy_blocked", Vec::new())
    } else {
        ("blocked", "network", vec!["network_error"])
    };

    object.insert("access".into(), json!(access));
    if !access.is_empty() && access != "ok" {
        let mut detail = serde_json::Map::new();
        detail.insert("reason".into(), json!(reason));
        if !signals.is_empty() {
            detail.insert("signals".into(), json!(signals));
        }
        object.insert("access_detail".into(), Value::Object(detail));
    }
    // Policy-rejected targets (SSRF guard) stay out of reach: no fallback.
    if reason != "policy_blocked" && access != "ok" {
        object.insert(
            "fallback".into(),
            json!({
                "suggested_tools": ["open_workspace_tab", "read_current_page"],
                "hint": "Static fetch cannot serve this page. If available, reuse its workspace tab or call open_workspace_tab with kind \"browser\" and this URL to open it in the background. Pass the returned tab_id to read_current_page with mode \"article\". Use interact_current_page only when the content requires an action. Leave login or verification to the user.",
            }),
        );
    }
}

/// Only report a total outage if every source failed. Partial failure
/// without any usable links is different from an ordinary zero-hit search.
fn classify_search_access(output: &mut Value, sources_count: usize, source_errors_count: usize) {
    if sources_count == 0
        || source_errors_count == 0
        || !output
            .get("results")
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
    {
        return;
    }
    let all_failed = source_errors_count == sources_count;
    output["access"] = json!(if all_failed { "blocked" } else { "degraded" });
    output["access_detail"] = if all_failed {
        json!({"reason":"search_sources_failed","signals":["all_sources_failed"]})
    } else {
        json!({"reason":"search_incomplete","signals":["some_sources_failed"]})
    };
    output["fallback"] = json!({
        "suggested_tools": ["open_workspace_tab", "read_current_page"],
        "hint": "No usable links and some providers were unavailable. Do not repeat the same request. If available, open a permitted search provider in a background tab with open_workspace_tab (kind browser), then use read_current_page in search_results mode with its tab_id. Preserve source and domain restrictions."
    });
}

#[async_trait]
impl Tool for FetchWebpageTool {
    fn name(&self) -> &str {
        "fetch_webpage"
    }

    fn description(&self) -> &str {
        "Fetch public http(s) web pages and extract readable text or JSON content. Useful for reading external documentation, release notes, API docs, or blog posts. Blocks localhost and private-network targets."
    }

    fn electron_native(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "urls": { "type": "array", "items": { "type": "string" } },
                "query": { "type": "string" },
                "max_chars": { "type": "integer" },
                "timeout_ms": { "type": "integer" }
            },
            "required": ["urls"]
        })
    }

    async fn execute(&self, input: Value, _services: &ToolServices) -> Result<Value> {
        let query = input
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let max_chars = input
            .get("max_chars")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_FETCH_MAX_CHARS as u64)
            .clamp(500, ABSOLUTE_FETCH_MAX_CHARS as u64) as usize;
        let timeout_ms = input
            .get("timeout_ms")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS)
            .clamp(1_000, MAX_FETCH_TIMEOUT_MS);
        let mut urls = input
            .get("urls")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .take(MAX_FETCH_URLS)
                    .map(ToOwned::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        // Retain compatibility with persisted pre-migration Rust calls.
        if urls.is_empty() {
            if let Some(url) = input
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                urls.push(url.to_string());
            }
        }
        if urls.is_empty() {
            let result = json!({
                "url": "",
                "ok": false,
                "content": "",
                "truncated": false,
                "fetched_at": worldbase_protocol::event::now_rfc3339(),
                "error": "At least one URL is required",
            });
            return Ok(json!({
                "query": query,
                "results": [result],
                "success_count": 0,
                "failure_count": 1,
            }));
        }

        let results = join_all(
            urls.iter()
                .map(|url| fetch_public_webpage(url, query, max_chars, timeout_ms, &[], &[])),
        )
        .await;
        let success_count = results
            .iter()
            .filter(|result| result.get("ok").and_then(Value::as_bool) == Some(true))
            .count();
        Ok(json!({
            "query": query,
            "failure_count": results.len().saturating_sub(success_count),
            "success_count": success_count,
            "results": results,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_html() {
        let html = r#"<html><head><style>x{}</style><script>alert('x')</script></head><body><h1>标题</h1><p>正文 &amp; <b>加粗</b></p></body></html>"#;
        let text = strip_html(html);
        assert!(text.contains("标题"));
        assert!(text.contains("正文 & 加粗"));
        assert!(!text.contains("alert"));
        assert!(!text.contains("x{}"));
        assert!(!text.contains('<'));
    }

    #[test]
    fn readable_html_extracts_primary_content_and_metadata() {
        let html = r#"
            <html><head>
              <title>Docs &amp; API</title>
              <meta name="description" content="Public API reference">
              <script>ignored()</script>
            </head><body>
              <nav>Navigation</nav>
              <main><h1>API</h1><p>Use the endpoint.</p><pre>curl https://example.com</pre></main>
              <footer>Footer</footer>
            </body></html>
        "#;
        let (title, description, text) =
            extract_readable_html(html, Some("https://example.com/docs"));
        assert_eq!(title.as_deref(), Some("Docs & API"));
        assert_eq!(description.as_deref(), Some("Public API reference"));
        assert!(text.contains("API"));
        assert!(text.contains("Use the endpoint."));
        assert!(text.contains("curl https://example.com"));
        assert!(!text.contains("Navigation"));
        assert!(!text.contains("ignored"));
        assert!(!text.contains("Footer"));
    }

    #[test]
    fn web_fetch_schema_retains_legacy_url_and_supports_fetch_options() {
        let schema = WebFetchTool.input_schema();
        let properties = schema
            .get("properties")
            .and_then(Value::as_object)
            .expect("web_fetch properties");
        assert!(properties.contains_key("url"));
        assert!(properties.contains_key("query"));
        assert!(properties.contains_key("max_chars"));
        assert!(properties.contains_key("timeout_ms"));
    }

    fn fetch_failure(error: &str) -> Value {
        json!({
            "url": "https://example.com/page",
            "ok": false,
            "content": "",
            "truncated": false,
            "fetched_at": "2026-01-01T00:00:00Z",
            "error": error,
        })
    }

    #[test]
    fn classify_marks_http_blocks_with_browser_fallback() {
        let mut result = json!({
            "url": "https://example.com/page",
            "ok": false,
            "status": 403,
            "status_text": "Forbidden",
            "content_type": "text/html",
            "content": "denied",
            "truncated": false,
            "fetched_at": "2026-01-01T00:00:00Z",
            "error": "HTTP 403 Forbidden",
        });
        classify_fetch_access(&mut result);
        assert_eq!(result["access"], "blocked");
        assert_eq!(result["access_detail"]["reason"], "http_blocked");
        assert_eq!(
            result["fallback"]["suggested_tools"][0],
            "open_workspace_tab"
        );
        let hint = result["fallback"]["hint"].as_str().unwrap();
        assert!(hint.contains("read_current_page"));
        assert!(hint.contains("background") && hint.contains("tab_id"));
    }

    #[test]
    fn classify_marks_challenge_shells_as_blocked_even_on_http_200() {
        let mut result = json!({
            "url": "https://example.com/page",
            "ok": true,
            "status": 200,
            "status_text": "OK",
            "content_type": "text/html; charset=utf-8",
            "title": "Just a moment...",
            "content": "cf-challenge please wait enable javascript and cookies",
            "truncated": false,
            "fetched_at": "2026-01-01T00:00:00Z",
            "error": Value::Null,
        });
        classify_fetch_access(&mut result);
        assert_eq!(result["access"], "blocked");
        assert_eq!(result["access_detail"]["reason"], "challenge");
        assert!(result.get("fallback").is_some());
    }

    #[test]
    fn classify_marks_thin_html_as_degraded() {
        let mut result = json!({
            "url": "https://example.com/spa",
            "ok": true,
            "status": 200,
            "status_text": "OK",
            "content_type": "text/html; charset=utf-8",
            "title": "SPA",
            "content": "<div id=app></div>",
            "truncated": false,
            "fetched_at": "2026-01-01T00:00:00Z",
            "error": Value::Null,
        });
        classify_fetch_access(&mut result);
        assert_eq!(result["access"], "degraded");
        assert_eq!(result["access_detail"]["reason"], "thin_content");
        assert!(result.get("fallback").is_some());
    }

    #[test]
    fn classify_keeps_rich_content_ok_without_extra_fields() {
        let body = "real article body ".repeat(40);
        let mut result = json!({
            "url": "https://example.com/docs",
            "ok": true,
            "status": 200,
            "status_text": "OK",
            "content_type": "text/html; charset=utf-8",
            "title": "Docs",
            "content": body,
            "truncated": false,
            "fetched_at": "2026-01-01T00:00:00Z",
            "error": Value::Null,
        });
        classify_fetch_access(&mut result);
        assert_eq!(result["access"], "ok");
        assert!(result.get("access_detail").is_none());
        assert!(result.get("fallback").is_none());
    }

    #[test]
    fn classify_never_suggests_fallback_for_policy_blocked_targets() {
        for error in [
            "Blocked target host",
            "Only http and https URLs are allowed",
            "Invalid URL",
        ] {
            let mut result = fetch_failure(error);
            classify_fetch_access(&mut result);
            assert_eq!(result["access"], "blocked");
            assert_eq!(result["access_detail"]["reason"], "policy_blocked");
            assert!(result.get("fallback").is_none(), "error: {error}");
        }
    }

    #[test]
    fn classify_flags_timeouts_as_blocked() {
        let mut result = fetch_failure("request timed out after 10000ms");
        classify_fetch_access(&mut result);
        assert_eq!(result["access"], "blocked");
        assert_eq!(result["access_detail"]["reason"], "timeout");
        assert!(result.get("fallback").is_some());
    }

    #[test]
    fn classify_search_requires_all_sources_failed_and_empty_results() {
        let mut all_failed = json!({
            "query": "q",
            "engine": "bing + duckduckgo",
            "results": [],
            "source_errors": [
                { "source": "bing", "error": "HTTP 403" },
                { "source": "duckduckgo", "error": "HTTP 429" }
            ],
            "fetched_at": "2026-01-01T00:00:00Z",
        });
        classify_search_access(&mut all_failed, 2, 2);
        assert_eq!(all_failed["access"], "blocked");
        assert_eq!(
            all_failed["access_detail"]["reason"],
            "search_sources_failed"
        );
        assert!(all_failed.get("fallback").is_some());
        assert!(all_failed["fallback"]["hint"]
            .as_str()
            .unwrap()
            .contains("search_results"));

        let mut incomplete = json!({ "query": "q", "results": [] });
        classify_search_access(&mut incomplete, 3, 2);
        assert_eq!(incomplete["access"], "degraded");
        assert_eq!(incomplete["access_detail"]["reason"], "search_incomplete");

        // Results exist: nothing to flag even with partial source errors.
        let mut partial = json!({ "query": "q", "results": [{ "rank": 1 }], "source_errors": [{ "source": "bing", "error": "x" }] });
        classify_search_access(&mut partial, 2, 1);
        assert!(partial.get("access").is_none());

        // Empty results without source errors is a legit no-hit query.
        let mut no_hits = json!({ "query": "q", "results": [] });
        classify_search_access(&mut no_hits, 2, 0);
        assert!(no_hits.get("access").is_none());
    }

    #[tokio::test]
    async fn public_fetch_rejects_private_targets_before_network_access() {
        for raw_url in [
            "http://127.0.0.1:1/",
            "http://10.0.0.1/",
            "http://[::1]/",
            "file:///etc/passwd",
        ] {
            let url = reqwest::Url::parse(raw_url).expect("test URL");
            assert!(
                validate_public_target(&url).await.is_err(),
                "target should be blocked: {raw_url}"
            );
        }
    }

    #[test]
    fn domain_filters_match_exact_hosts_and_subdomains() {
        assert!(matches_domain_filter("www.docs.example.com", "example.com"));
        assert!(matches_domain_filter("example.com", "www.example.com"));
        assert!(!matches_domain_filter("notexample.com", "example.com"));

        let filters = normalize_domain_filters(Some(&json!([
            "WWW.Example.com",
            "example.com",
            "docs.example.com"
        ])))
        .unwrap();
        assert_eq!(filters, vec!["example.com", "docs.example.com"]);
    }

    #[test]
    fn site_operators_intersect_with_explicit_domains() {
        let mut allowed = normalize_domain_filters(Some(&json!([
            "*.Example.com",
            "https://www.example.com/some/path"
        ])))
        .unwrap();
        let mut blocked = Vec::new();
        apply_site_operators(
            "手册 (site:docs.example.com OR site:unrelated.org) -site:old.docs.example.com",
            &mut allowed,
            &mut blocked,
        )
        .unwrap();
        assert_eq!(allowed, ["docs.example.com"]);
        assert_eq!(blocked, ["old.docs.example.com"]);
        assert!(
            validate_search_url("https://docs.example.com/guide", &allowed, &blocked).is_some()
        );
        for host in [
            "old.docs.example.com",
            "example.com",
            "unrelated.org",
            "docs.example.com.evil.org",
        ] {
            assert!(validate_search_url(&format!("https://{host}/"), &allowed, &blocked).is_none());
        }
        assert!(apply_site_operators("site:other.net", &mut allowed, &mut blocked).is_err());
        assert!(normalize_domain_filters(Some(&json!(["https://user@host.example.com"]))).is_err());
    }

    #[tokio::test]
    async fn auto_fetch_checks_domain_policy_before_dns() {
        let page = fetch_public_webpage(
            "https://not-allowed.example.com/doc",
            None,
            500,
            1000,
            &["docs.example.com".into()],
            &[],
        )
        .await;
        assert_eq!(page["access_detail"]["reason"], "policy_blocked");
        assert!(page.get("fallback").is_none());
    }

    #[test]
    fn search_locale_matches_node_profiles() {
        let chinese = detect_search_locale("Rust 文档");
        assert_eq!(chinese.bing_language, "zh-CN");
        assert_eq!(chinese.bing_country, "cn");
        assert_eq!(chinese.duckduckgo_region, "cn-zh");
        assert_eq!(chinese.accept_language, "zh-CN,zh;q=0.9,en;q=0.7");

        let japanese = detect_search_locale("Rust ドキュメント");
        assert_eq!(japanese.bing_language, "ja-JP");
        assert_eq!(japanese.bing_country, "jp");
        assert_eq!(japanese.duckduckgo_region, "jp-jp");

        let korean = detect_search_locale("Rust 문서");
        assert_eq!(korean.bing_language, "ko-KR");
        assert_eq!(korean.bing_country, "kr");
        assert_eq!(korean.duckduckgo_region, "kr-kr");

        let russian = detect_search_locale("Rust документация");
        assert_eq!(russian.bing_language, "ru-RU");
        assert_eq!(russian.bing_country, "ru");
        assert_eq!(russian.duckduckgo_region, "ru-ru");

        assert_eq!(
            detect_search_locale("Rust documentation"),
            DEFAULT_SEARCH_LOCALE
        );
    }

    #[test]
    fn duckduckgo_redirects_only_unwrap_known_redirect_urls() {
        assert!(unwrap_duckduckgo_url("#").is_empty());
        assert!(unwrap_duckduckgo_url("/settings").is_empty());
        assert_eq!(
            unwrap_duckduckgo_url("https://example.com/?uddg=unrelated"),
            "https://example.com/?uddg=unrelated"
        );
        assert_eq!(
            unwrap_duckduckgo_url(
                "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fguide&rut=abc"
            ),
            "https://docs.example.com/guide"
        );
    }

    #[test]
    fn search_url_validation_applies_domain_filters_and_ssrf() {
        assert!(validate_search_url("https://docs.example.com/", &[], &[]).is_some());
        assert!(validate_search_url(
            "https://[2606:4700:4700::1111]/",
            &["[2606:4700:4700::1111]".into()],
            &[]
        )
        .is_some());
        assert!(validate_search_url("https://8.8.8.8/docs", &["8.8.8.8".into()], &[]).is_some());
        assert!(validate_search_url("https://8.8.8.8/docs", &[], &["8.8.8.8".into()]).is_none());
        assert!(validate_search_url("http://127.0.0.1:8080/", &[], &[]).is_none());
        assert!(validate_search_url("file:///etc/passwd", &[], &[]).is_none());
    }

    #[test]
    fn canonical_keys_ignore_tracking_but_preserve_content_parameters() {
        let key = canonical_result_key("https://example.com/manual?id=1");
        assert_eq!(
            key,
            canonical_result_key(
                "https://example.com/manual?utm_source=test&id=1&gclid=x#subsection"
            )
        );
        assert_ne!(key, canonical_result_key("https://example.com/manual?id=2"));
    }

    #[test]
    fn search_matches_symbols_acronyms_and_unspaced_chinese_without_filling_with_noise() {
        let candidate = |title: &str, snippet: &str| SearchCandidate {
            item: SearchResultItem {
                rank: 1,
                title: title.into(),
                url: "https://example.com/guide".into(),
                snippet: snippet.into(),
                source: "example.com".into(),
                published_at: None,
            },
            search_engine: SearchSource::Bing,
            score: 0,
            matched_terms: 0,
        };
        for (query, title, snippet) in [
            ("C#", "Learn C#", ""),
            ("C++", "Learn C++", ""),
            ("茶", "茶文化", ""),
            ("MCP", "MCP SDK", ""),
            ("MCP", "Model Context Protocol", ""),
            ("上海博物馆开放时间", "上海博物馆", "常规开放时间"),
            ("Go", "Go language", ""),
        ] {
            let ranked = rerank_search_results(
                vec![
                    candidate(title, snippet),
                    candidate("Unrelated", "Google model"),
                ],
                query,
                6,
            );
            assert_eq!(ranked.len(), 1, "{query}");
            assert_eq!(ranked[0].title, title);
        }
        assert!(
            rerank_search_results(vec![candidate("Mountain in Japan", "")], "C#", 6).is_empty()
        );
        assert_eq!(
            build_search_terms("开源 (site:example.com OR site:example.org)"),
            ["开源"]
        );
    }

    #[test]
    fn language_match_considers_snippet_when_titles_are_identical() {
        let mut item = SearchResultItem {
            rank: 1,
            title: "Web contents".into(),
            url: "https://example.com/guide".into(),
            snippet: "日本語のドキュメント".into(),
            source: "example.com".into(),
            published_at: None,
        };
        let query = "Web contents";
        let terms = build_search_terms(query);
        let foreign = score_search_candidate(&item, query, &terms, false).0;
        item.snippet = "Read the manual.".into();
        assert!(score_search_candidate(&item, query, &terms, false).0 > foreign);
    }

    #[test]
    fn reranking_preserves_first_seen_order_for_complete_ties() {
        let candidate = |url: &str| SearchCandidate {
            item: SearchResultItem {
                rank: 1,
                title: "Unrelated result".into(),
                url: url.into(),
                snippet: "No matching terms".into(),
                source: "example.com".into(),
                published_at: None,
            },
            search_engine: SearchSource::Bing,
            score: 0,
            matched_terms: 0,
        };
        let ranked = rerank_search_results(
            vec![
                candidate("https://example.com/first"),
                candidate("https://example.com/second"),
                candidate("https://example.com/third"),
            ],
            "unrelated result",
            10,
        );
        assert_eq!(
            ranked
                .iter()
                .map(|item| item.url.as_str())
                .collect::<Vec<_>>(),
            vec![
                "https://example.com/first",
                "https://example.com/second",
                "https://example.com/third"
            ]
        );
    }

    #[test]
    fn technical_queries_add_github_and_expand_mcp() {
        let (sources, automatic) = resolve_search_sources(None, "Rust MCP server SDK").unwrap();
        assert!(automatic);
        assert_eq!(
            sources,
            vec![
                SearchSource::Bing,
                SearchSource::DuckDuckGo,
                SearchSource::GitHub
            ]
        );
        assert_eq!(
            build_search_query_variants("Rust MCP server"),
            vec!["Rust MCP server", "Rust Model Context Protocol server"]
        );
    }

    #[test]
    fn invalid_source_restrictions_cannot_silently_enable_automatic_search() {
        for value in [json!("bing"), json!(["bing", "typo"]), json!([false])] {
            assert!(resolve_search_sources(Some(&value), "Rust").is_err());
        }
        let (sources, automatic) = resolve_search_sources(
            Some(&json!(["Brave", "so360", "yahoo_jp", "brave"])),
            "Rust",
        )
        .unwrap();
        assert!(!automatic);
        assert_eq!(
            sources,
            [
                SearchSource::Brave,
                SearchSource::So360,
                SearchSource::YahooJp
            ]
        );
    }

    #[test]
    fn reranking_deduplicates_and_prefers_relevant_documentation() {
        let candidates = vec![
            SearchCandidate {
                item: SearchResultItem {
                    rank: 1,
                    title: "Rust SDK shopping page".into(),
                    url: "https://shop.example.com/rust".into(),
                    snippet: "Buy a product".into(),
                    source: "shop.example.com".into(),
                    published_at: None,
                },
                search_engine: SearchSource::Bing,
                score: 0,
                matched_terms: 0,
            },
            SearchCandidate {
                item: SearchResultItem {
                    rank: 2,
                    title: "Rust SDK API documentation".into(),
                    url: "https://docs.example.com/rust-sdk".into(),
                    snippet: "Rust SDK API reference and guide".into(),
                    source: "docs.example.com".into(),
                    published_at: None,
                },
                search_engine: SearchSource::DuckDuckGo,
                score: 0,
                matched_terms: 0,
            },
            SearchCandidate {
                item: SearchResultItem {
                    rank: 1,
                    title: "Duplicate result".into(),
                    url: "https://docs.example.com/rust-sdk".into(),
                    snippet: "less relevant".into(),
                    source: "docs.example.com".into(),
                    published_at: None,
                },
                search_engine: SearchSource::Bing,
                score: 0,
                matched_terms: 0,
            },
        ];
        let ranked = rerank_search_results(candidates, "Rust SDK API", 10);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].url, "https://docs.example.com/rust-sdk");
        assert_eq!(ranked[0].rank, 1);
    }

    #[test]
    fn web_search_schema_exposes_the_full_cross_platform_contract() {
        let schema = WebSearchTool.input_schema();
        let properties = schema["properties"].as_object().unwrap();
        for property in [
            "query",
            "limit",
            "sources",
            "allowed_domains",
            "blocked_domains",
            "auto_fetch_top_n",
            "fetch_max_chars",
            "fetch_timeout_ms",
        ] {
            assert!(properties.contains_key(property), "missing {property}");
        }
    }

    #[test]
    fn private_address_detection_covers_loopback_and_lan_ranges() {
        for address in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.1.1",
            "192.168.1.1",
            "::1",
            "fd00::1",
            "fe80::1",
        ] {
            assert!(is_private_ip(address.parse().unwrap()), "{address}");
        }
        assert!(!is_private_ip("8.8.8.8".parse().unwrap()));
        assert!(!is_private_ip("2606:4700:4700::1111".parse().unwrap()));
    }

    #[test]
    fn query_excerpt_prefers_matching_snippets() {
        let (content, _, strategy, snippets) = format_fetched_content(
            "First unrelated sentence. Rust harness parameters are documented here. Last unrelated sentence.",
            12_000,
            Some("Rust parameters"),
        );
        assert_eq!(strategy, "query_snippets");
        assert_eq!(snippets.len(), 1);
        assert!(content.contains("Rust harness parameters"));
    }

    #[test]
    fn short_matching_excerpt_does_not_make_a_long_page_look_blocked() {
        let text = format!(
            "{}。本馆的开放时间为每周二至周日。",
            "其他介绍。".repeat(100)
        );
        let (content, _, strategy, _) =
            format_fetched_content(&text, 500, Some("上海博物馆开放时间"));
        assert_eq!(strategy, "query_snippets");
        assert_eq!(content, "本馆的开放时间为每周二至周日");
        let mut result = json!({"ok":true,"status":200,"content":content,
            "source_chars":char_count(&text),"content_type":"text/html"});
        classify_fetch_access(&mut result);
        assert_eq!(result["access"], "ok");
        assert!(result.get("fallback").is_none());
    }
}
