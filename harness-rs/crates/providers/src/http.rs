use anyhow::{bail, Context, Result};
use bytes::Bytes;
use futures::{Stream, StreamExt};
use hmac::{Hmac, Mac};
use reqwest::{
    header::{HeaderMap, HeaderValue, RETRY_AFTER, USER_AGENT},
    Client, RequestBuilder, Response, StatusCode, Url,
};
use std::pin::Pin;
use std::sync::LazyLock;
use std::time::Duration;

pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
pub(crate) const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_ATTEMPTS: usize = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(30);
const CLIENT_USER_AGENT: &str = concat!("WorldBase/", env!("CARGO_PKG_VERSION"));

pub(crate) type ByteStream = Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send + 'static>>;

tokio::task_local! {
    static USAGE_ONLY: ();
}

/// Resume an already polled request, including one still waiting for headers.
/// The scope follows the future across awaits. No retry, parameter repair or
/// other new submission may start while discarding the obsolete proposal.
pub async fn interrupted_usage(
    request: impl std::future::Future<Output = Result<crate::ChunkStream>>,
) -> Option<crate::TokenUsage> {
    use futures::StreamExt;
    USAGE_ONLY
        .scope((), async move {
            let mut stream = request.await.ok()?;
            while let Some(chunk) = stream.next().await {
                if let crate::StreamChunk::Completed { usage, .. } = chunk.ok()? {
                    return Some(usage);
                }
            }
            None
        })
        .await
}

pub(crate) fn openai_auth(request: RequestBuilder, key: &str) -> RequestBuilder {
    if key == crate::LOCAL_NO_AUTH_KEY {
        request
    } else {
        request.bearer_auth(key)
    }
}

#[cfg(not(test))]
const RETRY_BASE_DELAY: Duration = Duration::from_secs(1);
#[cfg(test)]
const RETRY_BASE_DELAY: Duration = Duration::from_millis(10);

pub(crate) fn client() -> Client {
    Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(STREAM_IDLE_TIMEOUT)
        .build()
        .expect("static provider HTTP client configuration must be valid")
}

/// Go uses a stable conversation ID for routing and prompt caching. Build
/// headers once per operation so retries and protocol fallbacks keep that ID.
/// Do not disclose conversation IDs to other providers or lookalike hosts.
/// https://opencode.ai/docs/go/#where-can-i-use-it
pub(crate) fn session_headers(url: &Url, session_id: Option<&str>) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    if url.host_str() != Some("opencode.ai") {
        return Ok(headers);
    }
    let session = session_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    headers.insert(
        "x-opencode-session",
        HeaderValue::from_str(&session).context("invalid provider session ID")?,
    );
    headers.insert(USER_AGENT, HeaderValue::from_static(CLIENT_USER_AGENT));
    Ok(headers)
}

/// Compatible relays can otherwise derive affinity from the shared system
/// prompt and first turn. Keep the route stable only for this process,
/// endpoint, credential and conversation. Never expose a local ID to a relay.
pub(crate) fn chat_session_headers(
    url: &Url,
    api_key: &str,
    session_id: Option<&str>,
) -> Result<HeaderMap> {
    if matches!(
        url.host_str(),
        Some("opencode.ai" | "api.openai.com" | "api.anthropic.com")
    ) {
        return session_headers(url, session_id);
    }
    static ROUTING_KEY: LazyLock<uuid::Uuid> = LazyLock::new(uuid::Uuid::new_v4);
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(ROUTING_KEY.as_bytes())
        .expect("HMAC accepts any key length");
    let standalone;
    let id = match session_id.filter(|value| !value.trim().is_empty()) {
        Some(id) => id,
        None => {
            standalone = uuid::Uuid::new_v4().to_string();
            &standalone
        }
    };
    for part in [url.as_str(), api_key, id] {
        mac.update(&(part.len() as u64).to_be_bytes());
        mac.update(part.as_bytes());
    }
    let mut value = HeaderValue::from_str(&format!("{:x}", mac.finalize().into_bytes()))?;
    value.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert("x-session-id", value);
    headers.insert(
        reqwest::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    Ok(headers)
}

// The chat transport owns retries until the first response. Mark terminal
// failures explicitly so the outer stream loop cannot restart that budget.
#[derive(Debug)]
pub(crate) struct RetryExhausted(pub(crate) String);

impl std::fmt::Display for RetryExhausted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RetryExhausted {}

/// The transport exhausted its retry budget, or replaying the request could
/// duplicate already accepted work. Check the marker through anyhow contexts.
pub fn retry_exhausted(error: &anyhow::Error) -> bool {
    error.is::<RetryExhausted>()
}

pub(crate) async fn send_with_retry<F>(provider: &str, request: F) -> Result<Response>
where
    F: FnMut() -> RequestBuilder,
{
    send_with_retry_timeout(provider, REQUEST_TIMEOUT, request).await
}

pub(crate) async fn send_with_retry_timeout<F>(
    provider: &str,
    request_timeout: Duration,
    request: F,
) -> Result<Response>
where
    F: FnMut() -> RequestBuilder,
{
    RetryBudget {
        remaining: MAX_ATTEMPTS - 1,
        timeout: request_timeout,
        streaming_chat: false,
    }
    .send(provider, request)
    .await
}

/// Keep one transient-failure budget across all parameter corrections for a
/// single streaming chat request. Corrections still require an explicit 4xx.
pub(crate) struct RetryBudget {
    remaining: usize,
    timeout: Duration,
    streaming_chat: bool,
}

impl RetryBudget {
    pub(crate) fn chat() -> Self {
        Self {
            remaining: MAX_ATTEMPTS - 1,
            // Relays may buffer headers until the first token. Give that
            // first read the same inactivity window as all later SSE reads.
            // The client still applies the much shorter connect timeout.
            timeout: STREAM_IDLE_TIMEOUT,
            streaming_chat: true,
        }
    }

    pub(crate) async fn send(
        &mut self,
        provider: &str,
        mut request: impl FnMut() -> RequestBuilder,
    ) -> Result<Response> {
        for attempt in 1..=MAX_ATTEMPTS {
            if USAGE_ONLY.try_with(|_| ()).is_ok() {
                bail!("superseded chat request cannot be submitted again");
            }
            let request = request();
            let start = std::time::Instant::now();
            let result = tokio::time::timeout(self.timeout, request.send()).await;
            crate::latency::record(start, &result);
            let delay = match result {
                Ok(Ok(response)) => {
                    if self.remaining == 0
                        || !is_retryable_status(response.status())
                        || (self.streaming_chat && submission_marker(response.headers()))
                    {
                        return Ok(response);
                    }
                    retry_delay(attempt, &response)
                }
                // A failed connection did not reach the model. A timeout
                // waiting for headers after sending a chat POST is ambiguous:
                // the model may already be generating a metered response.
                Ok(Err(error))
                    if self.remaining > 0
                        && is_retryable_error(&error)
                        && (!self.streaming_chat || !error.is_timeout() || error.is_connect()) =>
                {
                    backoff(attempt)
                }
                Ok(Err(error)) => {
                    let message = format!("{provider} request failed after {attempt} attempt(s)");
                    return if self.streaming_chat {
                        Err(error).context(RetryExhausted(message))
                    } else {
                        Err(error).context(message)
                    };
                }
                Err(_) if self.remaining > 0 && !self.streaming_chat => backoff(attempt),
                Err(_) => {
                    let message = format!(
                        "{provider} request timed out waiting for response headers after {}s ({attempt} attempts)",
                        self.timeout.as_secs_f64()
                    );
                    if self.streaming_chat {
                        return Err(RetryExhausted(message).into());
                    }
                    bail!(message)
                }
            };
            if USAGE_ONLY.try_with(|_| ()).is_ok() {
                bail!("superseded chat request cannot be retried");
            }
            self.remaining -= 1;
            tokio::time::sleep(delay).await;
        }
        unreachable!("the bounded retry loop always returns on its final attempt")
    }
}

/// A rejection can coexist with an accepted job or metered operation.
/// A trace ID alone (e.g. x-request-id) is not an asynchronous job ID.
pub(crate) fn possible_submission(headers: &HeaderMap) -> bool {
    headers.contains_key(RETRY_AFTER)
        || headers.contains_key("retry_after")
        || submission_marker(headers)
}

// Retry-After alone is a normal rate-limit signal for a 429 or 503. A job
// identifier or billing marker must take precedence over that signal.
fn submission_marker(headers: &HeaderMap) -> bool {
    headers.keys().any(|key| {
        let key = key.as_str().replace('_', "-");
        key == "location"
            || [
                "job-id",
                "task-id",
                "operation-id",
                "billed",
                "billing",
                "usage",
                "cost",
                "charge",
                "payment",
                "price",
            ]
            .iter()
            .any(|part| key.contains(part))
    })
}

pub(crate) fn is_retryable_status(status: StatusCode) -> bool {
    status == StatusCode::REQUEST_TIMEOUT
        || status == StatusCode::TOO_MANY_REQUESTS
        || status.is_server_error()
}

pub(crate) async fn next_stream_chunk(
    provider: &str,
    stream: &mut ByteStream,
) -> Result<Option<Bytes>> {
    next_stream_chunk_with_timeout(provider, stream, STREAM_IDLE_TIMEOUT).await
}

async fn next_stream_chunk_with_timeout(
    provider: &str,
    stream: &mut ByteStream,
    idle_timeout: Duration,
) -> Result<Option<Bytes>> {
    match tokio::time::timeout(idle_timeout, stream.next()).await {
        Ok(Some(Ok(chunk))) => Ok(Some(chunk)),
        Ok(Some(Err(error))) if error.is_timeout() => {
            Err(error).context(RetryExhausted(format!("{provider} stream read timed out")))
        }
        Ok(Some(Err(error))) => {
            Err(error).with_context(|| format!("{provider} stream read failed"))
        }
        Ok(None) => Ok(None),
        Err(_) => Err(RetryExhausted(format!(
            "{provider} stream idle timed out after {}s",
            idle_timeout.as_secs_f64()
        ))
        .into()),
    }
}

fn is_retryable_error(error: &reqwest::Error) -> bool {
    error.is_connect() || error.is_timeout() || error.is_request()
}

fn retry_delay(attempt: usize, response: &Response) -> Duration {
    response
        .headers()
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
        .map(|delay| delay.min(MAX_RETRY_AFTER))
        .unwrap_or_else(|| backoff(attempt))
}

fn backoff(attempt: usize) -> Duration {
    RETRY_BASE_DELAY.saturating_mul(1 << attempt.saturating_sub(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn discarded_request_cannot_send_or_repair_a_submission() {
        let usage = interrupted_usage(async {
            let mut retries = RetryBudget::chat();
            retries.send("test", || panic!("unexpected POST")).await?;
            unreachable!()
        })
        .await;
        assert!(usage.is_none());
        assert!(USAGE_ONLY.try_with(|_| ()).is_err());
    }

    #[test]
    fn opencode_session_headers_are_scoped_and_validate_ids() {
        let url = Url::parse("https://opencode.ai/zen/go/v1/responses").unwrap();
        assert_eq!(
            session_headers(&url, Some("conversation-a")).unwrap()["x-opencode-session"],
            "conversation-a"
        );
        assert!(session_headers(&url, Some("bad\r\nheader")).is_err());
        for host in ["api.openai.com", "opencode.ai.example.org", "example.org"] {
            let url = Url::parse(&format!("https://{host}/v1")).unwrap();
            assert!(session_headers(&url, Some("conversation-a"))
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn relay_route_is_opaque_and_scoped_to_the_endpoint_and_credential() {
        let route = |url: &str, key: &str| {
            chat_session_headers(&Url::parse(url).unwrap(), key, Some("private-session")).unwrap()
        };
        let url = "https://relay.example/api/chat/completions";
        let headers = route(url, "key-a");
        let session = &headers["x-session-id"];
        assert!(session.is_sensitive());
        assert_eq!(headers["cache-control"], "no-store");
        assert_ne!(session, &route(url, "key-b")["x-session-id"]);
        assert_ne!(
            session,
            &route("https://relay.example/other", "key-a")["x-session-id"]
        );
        assert_ne!(
            session,
            &route("https://other.example/api/chat/completions", "key-a")["x-session-id"]
        );
        assert!(route("https://api.openai.com/v1/responses", "key-a").is_empty());
        assert!(route("https://api.anthropic.com/v1/messages", "key-a").is_empty());
    }

    #[test]
    fn billable_or_accepted_rejections_are_not_parameter_negotiations() {
        let mut headers = HeaderMap::new();
        headers.insert("x-request-id", "trace".parse().unwrap());
        assert!(!possible_submission(&headers));
        for key in ["x-job-id", "x-task_id", "location", "x-usage", "x-billed"] {
            headers.insert(key, "123".parse().unwrap());
            assert!(possible_submission(&headers));
            headers.remove(key);
        }
    }

    #[test]
    fn retry_statuses_cover_transient_http_failures_only() {
        for status in [408, 429, 500, 501, 503, 511] {
            assert!(is_retryable_status(StatusCode::from_u16(status).unwrap()));
        }
        for status in [400, 401, 404, 409, 422] {
            assert!(!is_retryable_status(StatusCode::from_u16(status).unwrap()));
        }
    }

    #[tokio::test]
    async fn retries_transient_response_before_returning_success() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for status in ["503 Service Unavailable", "200 OK"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0_u8; 4096];
                let _ = socket.read(&mut request).await.unwrap();
                let body = if status.starts_with("200") {
                    "ready"
                } else {
                    "retry"
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let client = client();
        let url = format!("http://{address}/retry");
        let response = send_with_retry("test", || client.get(&url)).await.unwrap();

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "ready");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn retries_a_connection_that_closes_before_response_headers() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut first, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 4096];
            let _ = first.read(&mut request).await.unwrap();
            drop(first);

            let (mut second, _) = listener.accept().await.unwrap();
            let _ = second.read(&mut request).await.unwrap();
            second
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok")
                .await
                .unwrap();
        });

        let client = client();
        let url = format!("http://{address}/network-retry");
        let response = send_with_retry("test", || client.get(&url)).await.unwrap();

        assert_eq!(response.text().await.unwrap(), "ok");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn stream_reads_fail_after_the_idle_deadline() {
        let mut stream: ByteStream = Box::pin(futures::stream::pending());

        let error = next_stream_chunk_with_timeout("test", &mut stream, Duration::from_millis(1))
            .await
            .unwrap_err();

        assert!(error.to_string().contains("stream idle timed out"));
        assert!(retry_exhausted(&error.context("stream")));
        // Interruptions other than an exhausted timeout stay recoverable.
        assert!(!retry_exhausted(&anyhow::anyhow!("connection reset")));
    }
}
