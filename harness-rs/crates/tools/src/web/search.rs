//! Bounded, process-local reuse of public results and source failover.
//! A provider request never includes cookies or a model/provider credential.

use super::{
    build_search_terms, detect_search_locale, is_technical_query, matches_domain_filter,
    rerank_search_results, score_search_candidate,
    sources::{self, SourceError, SourceResult},
    validate_search_url, SearchCandidate, SearchResultItem, SearchSource,
};
use futures::{stream::FuturesUnordered, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::{sync::OnceCell, time::Instant};

const SEARCH_BUDGET: Duration = Duration::from_secs(7);
const FALLBACK_DELAY: Duration = Duration::from_millis(850);
const MERGE_GRACE: Duration = Duration::from_millis(350);
const CACHE_TTL: Duration = Duration::from_secs(90);
const CACHE_CAPACITY: usize = 48;

struct Entry {
    source: SearchSource,
    key: [u8; 32],
    expires: Instant,
    result: Arc<OnceCell<SourceResult>>,
}

#[derive(Default)]
struct Cache {
    entries: VecDeque<Entry>,
    retry_at: HashMap<SearchSource, Instant>,
    gates: HashMap<SearchSource, Arc<tokio::sync::Mutex<()>>>,
}

impl Cache {
    fn check_cooldown(&self, source: SearchSource) -> Result<(), SourceError> {
        let now = Instant::now();
        if let Some(until) = self.retry_at.get(&source).filter(|until| **until > now) {
            let mut err =
                SourceError::new("cooldown", "Waiting before contacting this provider again");
            let remaining = *until - now;
            err.retry_after = Some(remaining.as_secs() + u64::from(remaining.subsec_nanos() != 0));
            return Err(err);
        }
        Ok(())
    }

    fn reserve(
        &mut self,
        source: SearchSource,
        query: &str,
    ) -> Result<Arc<OnceCell<SourceResult>>, SourceError> {
        let now = Instant::now();
        let key: [u8; 32] = Sha256::digest(query.as_bytes()).into();
        // A cancelled initializer with no live waiters must not bypass a
        // subsequent cooldown for the provider.
        self.entries.retain(|entry| {
            entry.expires > now
                && (entry.result.initialized() || Arc::strong_count(&entry.result) > 1)
        });
        if let Some(entry) = self
            .entries
            .iter()
            .find(|entry| entry.source == source && entry.key == key)
        {
            return Ok(entry.result.clone());
        }
        self.check_cooldown(source)?;
        if self.entries.len() >= CACHE_CAPACITY {
            self.entries.pop_front();
        }
        let result = Arc::new(OnceCell::new());
        self.entries.push_back(Entry {
            source,
            key,
            expires: now + CACHE_TTL,
            result: result.clone(),
        });
        Ok(result)
    }

    fn finish(
        &mut self,
        source: SearchSource,
        cell: &Arc<OnceCell<SourceResult>>,
        result: &SourceResult,
    ) {
        if result.as_ref().is_ok_and(|items| !items.is_empty()) {
            return;
        }
        // Do not cache empty, malformed, or failed responses as search hits.
        self.entries
            .retain(|entry| !Arc::ptr_eq(&entry.result, cell));
        if let Err(error) = result {
            self.pause(source, error);
        }
    }

    fn pause(&mut self, source: SearchSource, error: &SourceError) {
        if error.kind == "cooldown" {
            return;
        }
        let seconds = error.retry_after.unwrap_or(match error.kind {
            "rate_limited" | "challenge" | "http_blocked" => 90,
            _ => 10,
        });
        let until = Instant::now() + Duration::from_secs(seconds.clamp(1, 3600));
        self.retry_at
            .entry(source)
            .and_modify(|t| *t = (*t).max(until))
            .or_insert(until);
    }
}

async fn cached_request(
    client: &reqwest::Client,
    source: SearchSource,
    query: &str,
) -> SourceResult {
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);
    request_once(
        &CACHE,
        source,
        query,
        sources::request(client, source, query),
    )
    .await
}

async fn request_once(
    cache: &Mutex<Cache>,
    source: SearchSource,
    query: &str,
    request: impl Future<Output = Result<sources::Reply, SourceError>>,
) -> SourceResult {
    let cell = cache.lock().unwrap().reserve(source, query)?;
    // Concurrent chats with the same public query share one in-flight request.
    // Cancellation drops the initializer; another waiter can take its place.
    cell.get_or_init(|| async {
        // Different searches can use different providers concurrently, but
        // avoid bursts of new searches to the same provider on one local IP.
        let gate = cache
            .lock()
            .unwrap()
            .gates
            .entry(source)
            .or_default()
            .clone();
        let _permit = gate.lock().await;
        let ready = cache.lock().unwrap().check_cooldown(source);
        let response = match ready {
            Ok(()) => request.await,
            Err(err) => Err(err),
        };
        let mut cache = cache.lock().unwrap();
        let result = response.map(|reply| {
            if let Some(warning) = &reply.warning {
                cache.pause(source, warning);
            }
            reply.items
        });
        cache.finish(source, &cell, &result);
        result
    })
    .await
    .clone()
}

pub(super) struct SearchPlan<'a> {
    pub query: &'a str,
    pub variants: &'a [String],
    pub limit: usize,
    pub allowed: &'a [String],
    pub blocked: &'a [String],
    pub primary: Vec<SearchSource>,
    pub automatic: bool,
}

pub(super) struct Report {
    pub sources: Vec<SearchSource>,
    pub errors: Vec<Value>,
    pub results: Vec<SearchResultItem>,
}

fn allowed_search_redirect(first: &reqwest::Url, next: &reqwest::Url) -> bool {
    if next.scheme() != "https"
        || next.port_or_known_default() != Some(443)
        || !next.username().is_empty()
        || next.password().is_some()
    {
        return false;
    }
    // Never send a query to an unselected provider via a cross-site redirect.
    match (first.host_str(), next.host_str()) {
        (Some("www.bing.com"), Some("cn.bing.com"))
        | (Some("html.duckduckgo.com"), Some("duckduckgo.com")) => true,
        (Some(first), Some(next)) => first == next,
        _ => false,
    }
}

impl SearchPlan<'_> {
    fn backups(&self) -> VecDeque<SearchSource> {
        if !self.automatic {
            return VecDeque::new();
        }
        if detect_search_locale(self.query).bing_country == "cn" {
            [
                SearchSource::So360,
                SearchSource::YahooJp,
                SearchSource::Brave,
            ]
            .into()
        } else {
            [
                SearchSource::YahooJp,
                SearchSource::So360,
                SearchSource::Brave,
            ]
            .into()
        }
    }

    fn wire_query(&self, source: SearchSource, variant: &str) -> String {
        // An allowlist is both a search hint and a hard post-filter. Never
        // rely on the provider to implement the site operator correctly.
        if source == SearchSource::GitHub {
            return variant
                .split_whitespace()
                .filter(|word| !super::is_site_operator(word))
                .collect::<Vec<_>>()
                .join(" ");
        }
        if self.allowed.is_empty()
            || self.allowed.len() > 5
            || variant
                .split_whitespace()
                .any(|s| s.to_ascii_lowercase().starts_with("site:"))
        {
            return variant.to_string();
        }
        if self.allowed.len() == 1 {
            return format!("{variant} site:{}", self.allowed[0]);
        }
        let sites = self
            .allowed
            .iter()
            .map(|d| format!("site:{d}"))
            .collect::<Vec<_>>()
            .join(" OR ");
        format!("{variant} ({sites})")
    }

    async fn attempt<F, Fut>(&self, source: SearchSource, request: &F) -> SourceResult
    where
        F: Fn(SearchSource, String) -> Fut,
        Fut: Future<Output = SourceResult>,
    {
        for variant in self.variants {
            let args = self.wire_query(source, variant);
            if args.is_empty() {
                continue;
            }
            // Expand acronyms only when the first search completed without hits.
            // Never retry a challenge with a spelling change.
            let mut items = request(source, args).await?;
            items.retain(|item| {
                validate_search_url(&item.url, self.allowed, self.blocked).is_some()
            });
            if !items.is_empty() {
                return Ok(items);
            }
        }
        Ok(Vec::new())
    }

    pub async fn run(mut self) -> anyhow::Result<Report> {
        if self.automatic
            && ((!self.allowed.is_empty()
                && !self
                    .allowed
                    .iter()
                    .any(|d| matches_domain_filter("github.com", d)))
                || self
                    .blocked
                    .iter()
                    .any(|d| matches_domain_filter("github.com", d)))
        {
            self.primary.retain(|s| *s != SearchSource::GitHub);
        }
        let client = reqwest::Client::builder()
            .user_agent("WorldBase AI Agent/1.0")
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() < 3
                    && attempt
                        .previous()
                        .first()
                        .is_some_and(|first| allowed_search_redirect(first, attempt.url()))
                {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .build()?;
        Ok(self
            .collect(|source, query| {
                let client = &client;
                async move { cached_request(client, source, &query).await }
            })
            .await)
    }

    async fn collect<F, Fut>(&self, request: F) -> Report
    where
        F: Fn(SearchSource, String) -> Fut,
        Fut: Future<Output = SourceResult>,
    {
        let start = Instant::now();
        let deadline = start + SEARCH_BUDGET;
        let mut next_wave = start + FALLBACK_DELAY;
        let mut backups = self.backups();
        let mut sources = self.primary.clone();
        let mut pending = FuturesUnordered::new();
        let start_one = |source| {
            let task = self.attempt(source, &request);
            async move { (source, task.await) }
        };
        for source in &sources {
            pending.push(start_one(*source));
        }

        let terms = build_search_terms(self.query);
        let technical = is_technical_query(self.query);
        let mut good_hits = 0;
        let mut finish_by = deadline;
        let mut responses = HashMap::new();
        loop {
            if Instant::now() >= finish_by {
                break;
            }
            if pending.is_empty() || Instant::now() >= next_wave {
                // Only contact the next provider if earlier replies are
                // insufficient or slow.
                if let Some(source) = backups.pop_front() {
                    sources.push(source);
                    pending.push(start_one(source));
                    next_wave = Instant::now() + FALLBACK_DELAY;
                }
            }
            if pending.is_empty() {
                break;
            }
            let wake_at = if backups.is_empty() {
                finish_by
            } else {
                next_wave.min(finish_by)
            };
            let Ok(Some((source, response))) =
                tokio::time::timeout_at(wake_at, pending.next()).await
            else {
                continue;
            };
            if let Ok(items) = &response {
                if source != SearchSource::GitHub {
                    good_hits += items
                        .iter()
                        .filter(|item| {
                            let (_, matches) =
                                score_search_candidate(item, self.query, &terms, technical);
                            matches * 3 >= terms.len() * 2
                        })
                        .count();
                }
                if good_hits >= self.limit.min(2) {
                    backups.clear();
                    // Give other sources a short opportunity to improve coverage.
                    if self.automatic {
                        finish_by = finish_by.min(Instant::now() + MERGE_GRACE);
                    }
                }
            }
            responses.insert(source, response);
        }

        let mut candidates = Vec::new();
        let mut errors = Vec::new();
        // Process results in plan order, independent of network completion order.
        for &source in &sources {
            let response = match responses.remove(&source) {
                Some(result) => result,
                None if finish_by < deadline => continue,
                None => Err(SourceError::new("timeout", "Search budget exhausted")),
            };
            match response {
                Ok(items) => candidates.extend(items.into_iter().map(|item| SearchCandidate {
                    item,
                    search_engine: source,
                    score: 0,
                    matched_terms: 0,
                })),
                Err(error) => {
                    let mut entry =
                        json!({"source":source.as_str(),"error":error.message,"reason":error.kind});
                    if let Some(seconds) = error.retry_after {
                        entry["retry_after_seconds"] = json!(seconds);
                    }
                    errors.push(entry);
                }
            }
        }
        Report {
            sources,
            errors,
            results: rerank_search_results(candidates, self.query, self.limit),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use SearchSource::*;

    fn plan(variants: &[String]) -> SearchPlan<'_> {
        SearchPlan {
            query: &variants[0],
            variants,
            allowed: &[],
            blocked: &[],
            limit: 1,
            automatic: true,
            primary: vec![Bing, DuckDuckGo],
        }
    }

    fn hit(domain: &str, title: &str) -> SearchResultItem {
        SearchResultItem {
            rank: 1,
            title: title.to_string(),
            url: format!("https://{domain}/guide"),
            snippet: String::new(),
            source: domain.into(),
            published_at: None,
        }
    }

    #[test]
    fn redirects_cannot_switch_providers_or_downgrade_the_request() {
        let start = reqwest::Url::parse("https://www.bing.com/search").unwrap();
        let allowed =
            |url: &str| allowed_search_redirect(&start, &reqwest::Url::parse(url).unwrap());
        assert!(allowed("https://www.bing.com/search?q=rust"));
        assert!(allowed("https://cn.bing.com/search?q=rust"));
        for url in [
            "https://api.github.com/",
            "https://www.so.com/",
            "https://127.0.0.1/",
            "http://cn.bing.com/",
            "https://www.bing.com:8080/",
            "https://user@www.bing.com/",
        ] {
            assert!(!allowed(url), "{url}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn second_fallback_preserves_all_domain_restrictions_after_rate_limiting() {
        let variants = ["React useEffect cleanup".into()];
        let allowed = ["react.dev".into(), "reactjs.org".into()];
        let blocked = ["old.react.dev".into()];
        let mut plan = plan(&variants);
        plan.allowed = &allowed;
        plan.blocked = &blocked;
        let report = plan
            .collect(|source, query| async move {
                assert_eq!(
                    query,
                    "React useEffect cleanup (site:react.dev OR site:reactjs.org)"
                );
                match source {
                    Bing => Ok(vec![]),
                    DuckDuckGo => Err(SourceError::new("challenge", "verification required")),
                    YahooJp => Err(SourceError::new("rate_limited", "HTTP 429")),
                    So360 => Ok(["react.dev", "old.react.dev", "notreact.dev"]
                        .into_iter()
                        .map(|domain| hit(domain, "React useEffect cleanup"))
                        .collect()),
                    _ => unreachable!(),
                }
            })
            .await;
        assert_eq!(report.sources, [Bing, DuckDuckGo, YahooJp, So360]);
        assert_eq!(report.results.len(), 1);
        assert_eq!(report.results[0].source, "react.dev");
        assert_eq!(report.errors.len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn two_good_results_avoid_waiting_for_an_unresponsive_provider_or_the_full_limit() {
        let variants = ["公共交通".into()];
        let mut plan = plan(&variants);
        plan.limit = 6;
        let start = Instant::now();
        let report = plan
            .collect(|source, _| async move {
                match source {
                    Bing => Ok(vec![
                        hit("a.example.com", "公共交通"),
                        hit("b.example.com", "公共交通"),
                    ]),
                    DuckDuckGo => std::future::pending().await,
                    _ => panic!("no need for another provider"),
                }
            })
            .await;
        assert_eq!(report.results.len(), 2);
        assert_eq!(start.elapsed(), MERGE_GRACE);
    }

    #[tokio::test(start_paused = true)]
    async fn slow_source_does_not_hold_useful_results_hostage() {
        let variants = ["Rust async book".into()];
        let start = Instant::now();
        let report = plan(&variants)
            .collect(|source, _| async move {
                match source {
                    Bing => Ok(vec![hit("docs.example.com", "Rust async book")]),
                    DuckDuckGo => std::future::pending().await,
                    _ => panic!("enough results; no need for backup"),
                }
            })
            .await;
        assert_eq!(report.results.len(), 1);
        assert_eq!(report.sources, [Bing, DuckDuckGo]);
        assert!(report.errors.is_empty());
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn backups_start_before_an_unresponsive_source_times_out() {
        let variants = ["自动检索示例".into()];
        let start = Instant::now();
        let report = plan(&variants)
            .collect(|source, _| async move {
                match source {
                    Bing => std::future::pending().await,
                    DuckDuckGo => Err(SourceError::new("challenge", "verification required")),
                    So360 => Ok(vec![hit("example.com", "自动检索示例")]),
                    YahooJp => Ok(Vec::new()),
                    _ => unreachable!(),
                }
            })
            .await;
        assert_eq!(report.results[0].source, "example.com");
        assert_eq!(report.errors[0]["reason"], "challenge");
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test(start_paused = true)]
    async fn overall_deadline_bounds_all_providers() {
        let variants = ["Rust async book".into()];
        let start = Instant::now();
        let report = plan(&variants).collect(|_, _| std::future::pending()).await;
        assert!(report.results.is_empty());
        assert_eq!(report.errors.len(), 5);
        assert_eq!(report.errors[2]["reason"], "timeout");
        assert_eq!(start.elapsed(), SEARCH_BUDGET);
    }

    #[tokio::test]
    async fn unrelated_results_trigger_backup_even_when_provider_reported_success() {
        let variants = ["tokio select macro".into()];
        let allowed = ["docs.rs".into()];
        let mut plan = plan(&variants);
        plan.allowed = &allowed;
        let report = plan
            .collect(|source, query| async move {
                assert_eq!(query, "tokio select macro site:docs.rs");
                Ok(match source {
                    Bing => vec![hit("docs.rs", "unrelated jazz")],
                    DuckDuckGo => vec![hit("notdocs.rs", "tokio select macro")],
                    YahooJp => vec![hit("docs.rs", "tokio select macro")],
                    _ => unreachable!(),
                })
            })
            .await;
        assert_eq!(report.results.len(), 1);
        assert_eq!(report.results[0].title, "tokio select macro");
        assert_eq!(report.sources, [Bing, DuckDuckGo, YahooJp]);
    }

    #[tokio::test]
    async fn generic_documentation_does_not_hide_unavailable_specific_reference() {
        let variants = ["Python pathlib 官方文档".into()];
        let mut plan = plan(&variants);
        let generic = || hit("docs.python.org", "Python 教程 — Python 文档");
        let report = plan
            .collect(|source, _| async move {
                match source {
                    Bing => Ok(vec![generic()]),
                    Brave => Ok(vec![hit("docs.python.org", "pathlib — Python 标准库")]),
                    _ => Err(SourceError::new("challenge", "verification required")),
                }
            })
            .await;
        assert_eq!(report.results.len(), 1);
        assert!(report.results[0].title.starts_with("pathlib"));
        plan.automatic = false;
        let partial = plan
            .collect(|source, _| async move {
                if source == Bing {
                    Ok(vec![generic()])
                } else {
                    Err(SourceError::new("challenge", "verification required"))
                }
            })
            .await;
        assert!(partial.results.is_empty());
        assert_eq!(partial.errors.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn queued_queries_observe_cooldown_and_identical_queries_share_success() {
        let cache = Mutex::new(Cache::default());
        let work = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(sources::Reply {
                items: vec![hit("example.com", "book")],
                warning: Some(SourceError::new("rate_limited", "HTTP 429")),
            })
        };
        let unexpected = || async { panic!("a cached or rate limited request was sent") };
        let (first, duplicate, queued) = tokio::join!(
            biased;
            request_once(&cache, Brave, "book", work),
            request_once(&cache, Brave, "book", unexpected()),
            request_once(&cache, Brave, "other", unexpected()),
        );
        assert_eq!(first.unwrap().len(), 1);
        assert_eq!(duplicate.unwrap().len(), 1);
        assert_eq!(queued.unwrap_err().kind, "cooldown");
        assert_eq!(
            request_once(&cache, Brave, "book", unexpected())
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(cache.lock().unwrap().reserve(Bing, "other").is_ok());
    }

    #[tokio::test]
    async fn explicit_sources_never_fan_out_or_repeat_blocked_requests() {
        let variants = ["MCP".into(), "Model Context Protocol".into()];
        let mut plan = plan(&variants);
        plan.automatic = false;
        plan.primary = vec![DuckDuckGo];
        let report = plan
            .collect(|source, query| async move {
                assert_eq!(source, DuckDuckGo);
                assert_eq!(query, "MCP");
                Err(SourceError::new("challenge", "verification required"))
            })
            .await;
        assert_eq!(report.sources, [DuckDuckGo]);
        assert_eq!(report.errors.len(), 1);
        assert_eq!(report.errors[0]["reason"], "challenge");
        let expanded = plan
            .collect(|_, query| async move {
                if query == "MCP" {
                    Ok(vec![])
                } else {
                    Ok(vec![hit("example.com", "Model Context Protocol")])
                }
            })
            .await;
        assert_eq!(expanded.results.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn cache_is_bounded_coalesces_and_only_retains_successes() {
        let mut cache = Cache::default();
        let first = cache.reserve(Bing, "same").unwrap();
        assert!(Arc::ptr_eq(&first, &cache.reserve(Bing, "same").unwrap()));
        assert!(!Arc::ptr_eq(
            &first,
            &cache.reserve(YahooJp, "same").unwrap()
        ));
        cache.finish(Bing, &first, &Ok(vec![]));
        let next = cache.reserve(Bing, "same").unwrap();
        assert!(!Arc::ptr_eq(&first, &next));
        cache.finish(Bing, &next, &Ok(vec![hit("example.com", "same")]));
        assert!(Arc::ptr_eq(&next, &cache.reserve(Bing, "same").unwrap()));
        tokio::time::advance(CACHE_TTL).await;
        assert!(!Arc::ptr_eq(&next, &cache.reserve(Bing, "same").unwrap()));
        for i in 0..100 {
            let cell = cache.reserve(Bing, &i.to_string()).unwrap();
            cell.set(Ok(vec![hit("example.com", "ok")])).unwrap();
        }
        assert_eq!(cache.entries.len(), CACHE_CAPACITY);
    }

    #[tokio::test(start_paused = true)]
    async fn retry_after_only_pauses_the_affected_provider() {
        let mut cache = Cache::default();
        drop(cache.reserve(Bing, "cancelled").unwrap());
        let first = cache.reserve(Bing, "first").unwrap();
        let mut error = SourceError::new("rate_limited", "HTTP 429");
        error.retry_after = Some(120);
        cache.finish(Bing, &first, &Err(error));
        assert_eq!(
            cache.reserve(Bing, "cancelled").unwrap_err().kind,
            "cooldown"
        );
        tokio::time::advance(Duration::from_secs(91)).await;
        assert_eq!(cache.reserve(Bing, "next").unwrap_err().kind, "cooldown");
        assert!(cache.reserve(DuckDuckGo, "next").is_ok());
        tokio::time::advance(Duration::from_secs(30)).await;
        assert!(cache.reserve(Bing, "next").is_ok());
    }
}
