//! Direct requests to search providers. Keep parsing independent of transport
//! and domain filtering so a genuine no-hit page is distinct from a challenge.

use super::{
    decode_html_entities, detect_search_locale, extract_html_title, matches_domain_filter,
    normalize_hostname, response_body_limited, strip_html, unwrap_duckduckgo_url,
    validate_search_url, SearchResultItem, SearchSource, BING_SEARCH_ENDPOINT,
    DUCKDUCKGO_SEARCH_ENDPOINT, GITHUB_REPOSITORY_SEARCH_ENDPOINT, MAX_SEARCH_LIMIT,
    SEARCH_CANDIDATE_FACTOR,
};
use base64::Engine;
use futures::future::join_all;
use regex::Regex;
use reqwest::{header, Client, Url};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::LazyLock;
use std::time::Duration;

const MAX_ITEMS: usize = MAX_SEARCH_LIMIT * SEARCH_CANDIDATE_FACTOR;
const HTML: &str = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";
const SO360_ENDPOINT: &str = "https://www.so.com/s";
const YAHOO_JP_ENDPOINT: &str = "https://search.yahoo.co.jp/search";
const BRAVE_ENDPOINT: &str = "https://search.brave.com/search";
const BRAVE_LINK_PREFIX: &str = "https://search.brave.com/go/v1/";
const MAX_LINK_PREVIEWS: usize = 3;

#[derive(Clone, Debug)]
pub(super) struct SourceError {
    pub kind: &'static str,
    pub message: String,
    pub retry_after: Option<u64>,
}

impl SourceError {
    pub fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            retry_after: None,
        }
    }
    fn malformed() -> Self {
        Self::new("unexpected_response", "Unrecognized search response")
    }
    fn challenge() -> Self {
        Self::new(
            "challenge",
            "Search provider requested browser verification",
        )
    }
}

pub(super) type SourceResult = Result<Vec<SearchResultItem>, SourceError>;

pub(super) struct Reply {
    pub items: Vec<SearchResultItem>,
    // A rate limit on one preview must pause the provider without losing
    // already verified links from the same response.
    pub warning: Option<SourceError>,
}

fn search_request(source: SearchSource, query: &str) -> (Url, &'static str) {
    let locale = detect_search_locale(query);
    let (endpoint, parameter, accept) = match source {
        SearchSource::Bing => (
            BING_SEARCH_ENDPOINT,
            "q",
            "application/rss+xml,application/xml,text/xml;q=0.9,text/html;q=0.5",
        ),
        SearchSource::DuckDuckGo => (DUCKDUCKGO_SEARCH_ENDPOINT, "q", HTML),
        SearchSource::GitHub => (
            GITHUB_REPOSITORY_SEARCH_ENDPOINT,
            "q",
            "application/vnd.github+json",
        ),
        SearchSource::So360 => (SO360_ENDPOINT, "q", HTML),
        SearchSource::YahooJp => (YAHOO_JP_ENDPOINT, "p", HTML),
        SearchSource::Brave => (BRAVE_ENDPOINT, "q", HTML),
    };
    let mut url = Url::parse(endpoint).expect("static search endpoint");
    let mut params = url.query_pairs_mut();
    if source == SearchSource::Bing {
        params.append_pair("format", "rss");
    }
    params.append_pair(parameter, query);
    match source {
        SearchSource::Bing => {
            params
                .append_pair("cc", locale.bing_country)
                .append_pair("setlang", locale.bing_language);
        }
        SearchSource::DuckDuckGo => {
            params.append_pair("kl", locale.duckduckgo_region);
        }
        SearchSource::GitHub => {
            params.append_pair("per_page", "20");
        }
        _ => {}
    }
    drop(params);
    (url, accept)
}

pub(super) async fn request(
    client: &Client,
    source: SearchSource,
    query: &str,
) -> Result<Reply, SourceError> {
    let (url, accept) = search_request(source, query);
    let language = detect_search_locale(query).accept_language;
    let body = response_text(client, url, accept, language).await?;
    let items = parse(source, &body)?;
    if source == SearchSource::Brave {
        return brave_destinations(client, items, language).await;
    }
    Ok(Reply {
        items,
        warning: None,
    })
}

fn status_error(status: u16, location: &str) -> SourceError {
    match status {
        202 => SourceError::challenge(),
        300..=399 if super::contains_marker(location, &["captcha", "/challenge", "/verify"]) => {
            SourceError::challenge()
        }
        429 => SourceError::new("rate_limited", "HTTP 429 Too Many Requests"),
        401 | 403 => SourceError::new("http_blocked", format!("HTTP {status}")),
        _ => SourceError::new("http_error", format!("HTTP {status}")),
    }
}

async fn response_text(
    client: &Client,
    url: Url,
    accept: &str,
    language: &str,
) -> Result<String, SourceError> {
    let mut response = client
        .get(url)
        .header(header::ACCEPT, accept)
        .header(header::ACCEPT_LANGUAGE, language)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                SourceError::new("timeout", "Search request timed out")
            } else {
                SourceError::new("network", e.without_url().to_string())
            }
        })?;
    let status = response.status().as_u16();
    if status != 200 {
        let location = response
            .headers()
            .get(header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let mut err = status_error(status, location);
        err.retry_after = response
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(retry_after_seconds);
        return Err(err);
    }
    let body = response_body_limited(&mut response)
        .await
        .map_err(|_| SourceError::new("body_error", "Could not read bounded search response"))?;
    Ok(String::from_utf8_lossy(&body).into_owned())
}

// Brave can return a public "Check this link" page instead of a direct URL.
// Only read that provider's link previews. No request to the target website is
// made here. Never guess the destination from a shortened display breadcrumb.
async fn brave_destinations(
    client: &Client,
    items: Vec<SearchResultItem>,
    language: &str,
) -> Result<Reply, SourceError> {
    let mut previews = 0;
    let requests = items
        .into_iter()
        .filter(|entry| {
            if !entry.url.starts_with(BRAVE_LINK_PREFIX) {
                return true;
            }
            previews += 1;
            previews <= MAX_LINK_PREVIEWS
        })
        .map(|entry| async move {
            if !entry.url.starts_with(BRAVE_LINK_PREFIX) {
                return Ok(entry);
            }
            let url = Url::parse(&entry.url).map_err(|_| SourceError::malformed())?;
            let body = tokio::time::timeout(
                Duration::from_millis(1600),
                response_text(client, url, HTML, language),
            )
            .await
            .map_err(|_| SourceError::new("timeout", "Link preview timed out"))??;
            parse_brave_destination(&body, entry)
        });
    merge_previews(join_all(requests).await)
}

fn merge_previews(
    results: Vec<Result<SearchResultItem, SourceError>>,
) -> Result<Reply, SourceError> {
    let mut items = Vec::new();
    let mut warning = None;
    let mut error = None;
    for result in results {
        match result {
            Ok(hit) => items.push(hit),
            Err(err) if matches!(err.kind, "rate_limited" | "challenge" | "http_blocked") => {
                warning = Some(err);
            }
            Err(err) => error = Some(err),
        }
    }
    if items.is_empty() {
        if let Some(err) = warning.take().or(error) {
            return Err(err);
        }
    }
    Ok(Reply { items, warning })
}

// Hydration comments, inline scripts and SVG markup can contain strings
// looking like result tags. Keep them out of the HTML listing parser.
fn listing_markup(body: &str) -> Cow<'_, str> {
    static NOISE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?is)<!--.*?-->|<script\b[^>]*>.*?</script\s*>|<style\b[^>]*>.*?</style\s*>|<svg\b[^>]*>.*?</svg\s*>")
            .expect("search listing markup regex")
    });
    NOISE.replace_all(body, "")
}

fn parse_brave_destination(
    body: &str,
    entry: SearchResultItem,
) -> Result<SearchResultItem, SourceError> {
    let markup = listing_markup(body);
    let doc =
        tl::parse(&markup, tl::ParserOptions::default()).map_err(|_| SourceError::malformed())?;
    let destination = doc
        .query_selector("a.destination")
        .and_then(|mut links| links.next())
        .and_then(|node| node.get(doc.parser()))
        .and_then(tl::Node::as_tag)
        .and_then(|link| link.attributes().get("href").flatten());
    let Some(destination) = destination else {
        if super::contains_marker(
            &extract_html_title(body).unwrap_or_default(),
            super::CHALLENGE_MARKERS,
        ) {
            return Err(SourceError::challenge());
        }
        return Err(SourceError::malformed());
    };
    let raw = decode_html_entities(&destination.as_utf8_str());
    let mut hit = item(&raw, &entry.title, &entry.snippet).ok_or_else(SourceError::malformed)?;
    if hit.url.starts_with(BRAVE_LINK_PREFIX) {
        return Err(SourceError::malformed());
    }
    hit.rank = entry.rank;
    Ok(hit)
}

fn retry_after_seconds(value: &str) -> Option<u64> {
    value.trim().parse::<u64>().ok().or_else(|| {
        let until = chrono::DateTime::parse_from_rfc2822(value).ok()?;
        Some((until.timestamp() - chrono::Utc::now().timestamp()).max(0) as u64)
    })
}

fn parse(source: SearchSource, body: &str) -> SourceResult {
    let mut items = match source {
        SearchSource::GitHub => parse_github(body)?,
        SearchSource::Bing if body.contains("<rss") => parse_rss(body)?,
        _ => parse_html(source, body)?,
    };
    let mut seen = HashSet::new();
    items.retain(|item| seen.insert(item.url.clone()));
    for (index, item) in items.iter_mut().enumerate() {
        item.rank = index + 1;
    }
    Ok(items)
}

// Bound individual fields as well as the wire response, including for cache entries.
fn item(url: &str, title: &str, snippet: &str) -> Option<SearchResultItem> {
    if url.len() > 4096 {
        return None;
    }
    let parsed = validate_search_url(url, &[], &[])?;
    let clean = |value: &str, max: usize| {
        value
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(max)
            .collect::<String>()
    };
    Some(SearchResultItem {
        rank: 0,
        title: clean(
            if title.trim().is_empty() {
                parsed.as_str()
            } else {
                title
            },
            256,
        ),
        url: parsed.to_string(),
        snippet: clean(snippet, 700),
        source: normalize_hostname(parsed.host_str()?),
        published_at: None,
    })
}

fn parse_rss(body: &str) -> SourceResult {
    let doc = roxmltree::Document::parse(body).map_err(|_| SourceError::malformed())?;
    let channel = doc
        .root_element()
        .children()
        .find(|node| node.has_tag_name("channel"))
        .ok_or_else(SourceError::malformed)?;
    Ok(channel
        .children()
        .filter(|n| n.has_tag_name("item"))
        .take(MAX_ITEMS)
        .filter_map(|node| {
            let field = |name: &str| {
                node.children()
                    .find(|child| child.tag_name().name().eq_ignore_ascii_case(name))
                    .and_then(|child| child.text())
                    .unwrap_or_default()
                    .trim()
            };
            let mut hit = item(
                &unwrap_bing_url(field("link")),
                field("title"),
                &strip_html(field("description")),
            )?;
            let date = field("pubDate");
            hit.published_at = chrono::DateTime::parse_from_rfc2822(date)
                .or_else(|_| chrono::DateTime::parse_from_rfc3339(date))
                .ok()
                .map(|v| v.to_rfc3339());
            Some(hit)
        })
        .collect())
}

fn unwrap_bing_url(raw: &str) -> String {
    let Ok(url) = Url::parse(raw) else {
        return raw.to_string();
    };
    if !matches_domain_filter(url.host_str().unwrap_or_default(), "bing.com")
        || url.path() != "/ck/a"
    {
        return raw.to_string();
    }
    url.query_pairs()
        .find(|(k, _)| k == "u")
        .and_then(|(_, value)| {
            let encoded = value.strip_prefix("a1")?.trim_end_matches('=');
            let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(encoded)
                .ok()?;
            String::from_utf8(bytes).ok()
        })
        .unwrap_or_default()
}

fn descendant<'a, 'p>(
    parent: &tl::HTMLTag<'a>,
    parser: &'p tl::Parser<'a>,
    selector: &str,
) -> Option<&'p tl::HTMLTag<'a>> {
    parent
        .query_selector(parser, selector)?
        .next()?
        .get(parser)?
        .as_tag()
}

fn parse_html(source: SearchSource, body: &str) -> SourceResult {
    let markup = listing_markup(body);
    let doc =
        tl::parse(&markup, tl::ParserOptions::default()).map_err(|_| SourceError::malformed())?;
    let parser = doc.parser();
    let selector = match source {
        SearchSource::Bing => "li.b_algo",
        SearchSource::DuckDuckGo => ".result",
        SearchSource::So360 => "li.res-list",
        SearchSource::YahooJp => "#web",
        SearchSource::Brave => r#"[data-type="web"]"#,
        SearchSource::GitHub => return Err(SourceError::malformed()),
    };
    let mut items = Vec::new();
    let mut saw_results = false;
    for handle in doc
        .query_selector(selector)
        .into_iter()
        .flatten()
        .take(MAX_ITEMS)
    {
        let Some(row) = handle.get(parser).and_then(tl::Node::as_tag) else {
            continue;
        };
        let find = |selector| descendant(row, parser, selector);
        let link_in = |heading| find(heading).and_then(|h| descendant(h, parser, "a"));
        let text = |tag: &tl::HTMLTag<'_>| decode_html_entities(&tag.inner_text(parser));
        let mut add = |items: &mut Vec<_>,
                       link: &tl::HTMLTag<'_>,
                       snippet: Option<&tl::HTMLTag<'_>>| {
            let attrs = link.attributes();
            let attr = if source == SearchSource::So360 {
                "data-mdurl"
            } else {
                "href"
            };
            let Some(raw) = attrs.get(attr).flatten() else {
                return;
            };
            let raw = raw.as_utf8_str();
            saw_results |= !raw.trim().is_empty();
            let url = match source {
                SearchSource::DuckDuckGo => unwrap_duckduckgo_url(&raw),
                SearchSource::Bing => unwrap_bing_url(&decode_html_entities(&raw)),
                SearchSource::Brave if raw.starts_with("/go/v1/") => {
                    format!("https://search.brave.com{raw}")
                }
                _ => decode_html_entities(&raw),
            };
            let title = if source == SearchSource::Brave {
                find(".title").unwrap_or(link)
            } else {
                link
            };
            if let Some(hit) = item(&url, &text(title), &snippet.map(text).unwrap_or_default()) {
                items.push(hit);
            }
        };
        if source == SearchSource::YahooJp {
            for li in row
                .query_selector(parser, "li")
                .into_iter()
                .flatten()
                .take(MAX_ITEMS)
            {
                let Some(li) = li.get(parser).and_then(tl::Node::as_tag) else {
                    continue;
                };
                if let Some(link) = descendant(li, parser, "a") {
                    add(&mut items, link, descendant(li, parser, "div"));
                }
            }
            break;
        }
        let (link, snippet) = match source {
            SearchSource::Bing => (link_in("h2"), find("p")),
            SearchSource::DuckDuckGo => {
                if row.attributes().is_class_member("result--ad") {
                    continue;
                }
                (find("a.result__a"), find(".result__snippet"))
            }
            SearchSource::So360 => (
                link_in("h3.res-title"),
                find("[data-result-summary]").or_else(|| find(".res-desc")),
            ),
            SearchSource::Brave => (
                find("a"),
                find(".content").or_else(|| find(".snippet-description")),
            ),
            _ => unreachable!(),
        };
        if let Some(link) = link {
            add(&mut items, link, snippet);
        }
    }
    if !items.is_empty() {
        return Ok(items);
    }
    let title = extract_html_title(body).unwrap_or_default();
    if super::contains_marker(&title, super::CHALLENGE_MARKERS)
        || super::contains_marker(
            body,
            &[
                "anomaly-modal",
                "anomaly.js",
                "challenge-form",
                "cf-chl-",
                "captcha-form",
                "verify you are human",
                "unusual traffic",
                "人机验证",
                "请完成验证",
                "安全验证",
            ],
        )
    {
        return Err(SourceError::challenge());
    }
    if saw_results
        || super::contains_marker(
            body,
            &[
                "no-results",
                "no results found",
                "no results for",
                "class=\"b_no\"",
                "未找到相关搜索结果",
                "没有找到相关结果",
                "一致するウェブページは見つかりません",
                "に一致する情報は見つかりません",
            ],
        )
    {
        return Ok(items);
    }
    Err(SourceError::malformed())
}

fn parse_github(body: &str) -> SourceResult {
    let payload: Value = serde_json::from_str(body).map_err(|_| SourceError::malformed())?;
    let items = payload["items"]
        .as_array()
        .ok_or_else(SourceError::malformed)?;
    Ok(items
        .iter()
        .take(MAX_ITEMS)
        .filter_map(|repo| {
            let url = repo["html_url"].as_str()?;
            let mut parts = Vec::new();
            if let Some(description) = repo["description"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            {
                parts.push(description.trim().to_string());
            }
            if let Some(language) = repo["language"].as_str() {
                parts.push(format!("Language: {language}"));
            }
            if let Some(stars) = repo["stargazers_count"].as_u64() {
                parts.push(format!("Stars: {stars}"));
            }
            if let Some(topics) = repo["topics"].as_array() {
                let topics = topics
                    .iter()
                    .filter_map(Value::as_str)
                    .take(6)
                    .collect::<Vec<_>>();
                if !topics.is_empty() {
                    parts.push(format!("Topics: {}", topics.join(", ")));
                }
            }
            item(
                url,
                repo["full_name"].as_str().unwrap_or(url),
                &parts.join(" · "),
            )
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rss_preserves_cdata_dates_links_and_empty_channels() {
        let rss = r#"<rss version="2.0"><channel><item id="1">
            <title>Rust &amp; API</title>
            <link>https://docs.example.com/guide?a=1&amp;b=2</link>
            <description><![CDATA[<b>Official</b> API reference]]></description>
            <pubDate>Tue, 02 Jan 2024 15:04:05 GMT</pubDate>
            </item><item><link>http://127.0.0.1/</link></item></channel></rss>"#;
        let items = parse(SearchSource::Bing, rss).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "Rust & API");
        assert_eq!(items[0].url, "https://docs.example.com/guide?a=1&b=2");
        assert_eq!(items[0].snippet, "Official API reference");
        assert_eq!(
            items[0].published_at.as_deref(),
            Some("2024-01-02T15:04:05+00:00")
        );
        assert!(parse(SearchSource::Bing, "<rss><channel/></rss>")
            .unwrap()
            .is_empty());
        assert!(parse(SearchSource::Bing, "<rss><channel>").is_err());
    }

    #[test]
    fn bing_html_and_redirected_links_are_resolved_before_filtering() {
        let encode = |url: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(url);
        let body = format!(
            r#"<ol>
            <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1{}">Manual</a></h2><p>Details</p></li>
            <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1{}">Internal</a></h2></li>
            </ol>"#,
            encode("https://docs.example.com/guide"),
            encode("https://10.1.0.1/private")
        );
        let items = parse(SearchSource::Bing, &body).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].source, "docs.example.com");
        assert_eq!(items[0].snippet, "Details");
    }

    #[test]
    fn duckduckgo_handles_attribute_order_nested_text_and_missing_snippets() {
        let html = r#"
            <div class="result result--ad"><a href="https://ads.example.com" class="result__a">Buy</a></div>
            <div class="result"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fmanual&amp;rut=1" class="result__a extra">Rust &amp; <b>API</b></a></div>
            <div class='result'><a class='result__a' href='https://guide.example.com'>说明</a>
            <a class="result__snippet">使用<b>说明</b>与示例</a></div>
            <div class="result"><a class="result__a" href="/l/?uddg=http%3A%2F%2F127.0.0.1">Local</a></div>
            "#;
        let items = parse(SearchSource::DuckDuckGo, html).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].url, "https://docs.example.com/manual");
        assert_eq!(items[0].title, "Rust & API");
        assert_eq!(items[0].snippet, "");
        assert_eq!(items[1].snippet, "使用说明与示例");
    }

    #[test]
    fn backup_engines_keep_direct_destinations_and_omit_navigation() {
        let so = r#"<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=opaque" data-mdurl="https://www.example.com/visit"><em>参观</em>说明</a></h3><span data-result-summary>开放时间</span></li>"#;
        let so_hits = parse(SearchSource::So360, so).unwrap();
        assert_eq!(so_hits[0].url, "https://www.example.com/visit");
        assert_eq!(so_hits[0].title, "参观说明");
        assert_eq!(so_hits[0].snippet, "开放时间");
        let changed = so.replace("data-mdurl", "new-attr");
        assert_eq!(
            parse(SearchSource::So360, &changed).unwrap_err().kind,
            "unexpected_response"
        );
        let yahoo = r#"<nav><a href="https://example.com/unrelated">Login</a></nav>
            <div id="web"><ol><li><a href="https://example.com/docs"><b>Guide</b></a><div>How to read it</div></li></ol></div>"#;
        let yahoo_hits = parse(SearchSource::YahooJp, yahoo).unwrap();
        assert_eq!(yahoo_hits.len(), 1);
        assert_eq!(yahoo_hits[0].url, "https://example.com/docs");
        assert_eq!(yahoo_hits[0].snippet, "How to read it");
    }

    #[test]
    fn brave_uses_only_direct_links_or_destinations_explicitly_shown_in_link_previews() {
        let body = r#"
            <!--[--><!--]--><!----><script>let example = '<div data-type="web"><a href="https://bad.example.com/">Hidden</a></div>';</script>
            <div data-type="ad"><a href="https://ads.example.com/">Buy</a></div>
            <div class="snippet" data-type="web"><a href="/go/v1/abc"><cite>example.com</cite>
                <!--[-1--><!--]--><!----><div class="title search-snippet-title">Example <b>guide</b></div></a>
                <div class="content">About &amp; setup</div></div>
            <div data-type="web"><a href="https://docs.example.com"><div class="title">Manual</div></a></div>
        "#;
        let rows = parse(SearchSource::Brave, body).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].title, "Example guide");
        assert_eq!(rows[0].url, format!("{BRAVE_LINK_PREFIX}abc"));
        assert_eq!(rows[1].url, "https://docs.example.com/");
        let preview = r#"<a href="/">Back</a><a href="https://example.com/guide?a=b&amp;c=d" class="destination">Continue</a>"#;
        let hit = parse_brave_destination(preview, rows[0].clone()).unwrap();
        assert_eq!(hit.url, "https://example.com/guide?a=b&c=d");
        assert_eq!(hit.source, "example.com");
        assert_eq!(hit.snippet, "About & setup");
        let partial = merge_previews(vec![Ok(hit), Err(status_error(429, ""))]).unwrap();
        assert_eq!(partial.items.len(), 1);
        assert_eq!(partial.warning.unwrap().kind, "rate_limited");
        assert!(merge_previews(vec![Err(status_error(429, ""))]).is_err());
        for body in [
            r#"<a href="https://evil.example.com/">Other text</a>"#,
            r#"<a class="destination" href="http://127.0.0.1">Local</a>"#,
            r#"<a class="destination" href="https://search.brave.com/go/v1/a">Loop</a>"#,
        ] {
            assert!(parse_brave_destination(body, rows[0].clone()).is_err());
        }
    }

    #[test]
    fn verification_shells_are_not_search_misses() {
        assert_eq!(
            status_error(302, "http://qcaptcha.so.com/").kind,
            "challenge"
        );
        assert_eq!(status_error(302, "https://example.com/").kind, "http_error");
        assert_eq!(status_error(429, "").kind, "rate_limited");
        assert_eq!(status_error(202, "").kind, "challenge");
        for (source, body) in [
            (
                SearchSource::Bing,
                "<html><title>Just a moment...</title></html>",
            ),
            (
                SearchSource::DuckDuckGo,
                "<form id='challenge-form' action='//duckduckgo.com/anomaly.js'></form>",
            ),
            (SearchSource::So360, "<title>安全验证</title>"),
        ] {
            assert_eq!(parse(source, body).unwrap_err().kind, "challenge");
        }
        let source = SearchSource::DuckDuckGo;
        assert!(
            parse(source, "<div class='no-results'>No results found</div>")
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            parse(source, "<html><script>start()</script></html>")
                .unwrap_err()
                .kind,
            "unexpected_response"
        );
        let article = r#"<title>captcha</title><div class="result"><a class="result__a" href="https://example.com/help">Verify you are human</a></div>"#;
        assert_eq!(parse(source, article).unwrap().len(), 1);
        assert!(parse(SearchSource::GitHub, r#"{"items":[]}"#)
            .unwrap()
            .is_empty());
        assert!(parse(SearchSource::GitHub, r#"{"message":"API rate limit"}"#).is_err());
        assert_eq!(retry_after_seconds("60"), Some(60));
        assert_eq!(retry_after_seconds("invalid"), None);
    }

    #[test]
    fn queries_are_encoded_as_one_parameter_and_keep_the_provider_language() {
        for (source, param) in [
            (SearchSource::Bing, "q"),
            (SearchSource::DuckDuckGo, "q"),
            (SearchSource::So360, "q"),
            (SearchSource::YahooJp, "p"),
            (SearchSource::Brave, "q"),
            (SearchSource::GitHub, "q"),
        ] {
            let term = "中文 C++ & a=b #search";
            let (url, _) = search_request(source, term);
            assert_eq!(url.query_pairs().find(|(k, _)| k == param).unwrap().1, term);
            assert_eq!(url.scheme(), "https");
            assert!(url.fragment().is_none());
        }
    }
}
