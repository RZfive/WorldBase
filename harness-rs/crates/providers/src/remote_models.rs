//! Remote model catalog discovery for OpenAI-compatible and Anthropic APIs.

use crate::api_protocol::ApiProtocol;
use anyhow::{bail, Context, Result};
use chrono::Utc;
use hmac::{Hmac, Mac};
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION};
use reqwest::{Response, StatusCode, Url};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::time::Duration;
use std::{error::Error, fmt};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const ANTHROPIC_VERSION: &str = "2023-06-01";
const ARK_PLAN_ACTION: &str = "ListArkAgentPlanModel";
const ARK_PLAN_VERSION: &str = "2024-01-01";
const ARK_PLAN_SERVICE: &str = "ark";
const ARK_PLAN_SIGNED_HEADERS: &str = "content-type;host;x-content-sha256;x-date";
type HmacSha256 = Hmac<Sha256>;

pub async fn fetch_remote_models(
    base_url: &str,
    api_key: &str,
    api_protocol: &str,
) -> Result<Vec<String>> {
    let catalog =
        fetch_remote_catalog(base_url, api_key, api_protocol, None, None, "personal").await?;
    let models = parse_remote_models(&catalog);
    if models.is_empty() {
        bail!("provider returned no models");
    }
    Ok(models)
}

pub async fn fetch_remote_catalog(
    base_url: &str,
    api_key: &str,
    api_protocol: &str,
    catalog_access_key_id: Option<&str>,
    catalog_secret_access_key: Option<&str>,
    catalog_edition: &str,
) -> Result<Value> {
    fetch_remote_catalog_with_config(
        base_url,
        api_key,
        api_protocol,
        catalog_access_key_id,
        catalog_secret_access_key,
        catalog_edition,
        None,
    )
    .await
}

/// Fetch the remote model catalog. For `plugin:<id>` protocols the matching
/// plugin runtime must be supplied and must declare `provider.models`; other
/// protocols ignore `plugin`.
pub async fn fetch_remote_catalog_with_config(
    base_url: &str,
    api_key: &str,
    api_protocol: &str,
    catalog_access_key_id: Option<&str>,
    catalog_secret_access_key: Option<&str>,
    catalog_edition: &str,
    plugin: Option<&worldbase_plugins::ProviderPlugin>,
) -> Result<Value> {
    if let Some(plugin_id) = crate::api_protocol::plugin_protocol_id(api_protocol) {
        let Some(plugin) = plugin else {
            bail!("plugin provider runtime is missing for plugin {plugin_id}");
        };
        if plugin.id != plugin_id {
            bail!(
                "plugin provider runtime mismatch: provider expects plugin {plugin_id} but got {}",
                plugin.id
            );
        }
        if !plugin.manifest.has_capability("provider.models") {
            bail!("plugin {plugin_id} does not support provider.models");
        }
        let provider = crate::LuaChatProvider::from_plugin(plugin, base_url, api_key, "");
        let catalog = provider.fetch_models_catalog().await?;
        if parse_remote_models(&catalog).is_empty() {
            bail!("provider returned no models");
        }
        return Ok(catalog);
    }
    let base_url = base_url.trim();
    let api_key = api_key.trim();
    let parsed_base_url = Url::parse(base_url).context("invalid base URL")?;
    if is_ark_agent_plan_endpoint(&parsed_base_url) {
        let access_key_id = catalog_access_key_id.unwrap_or_default().trim();
        let secret_access_key = catalog_secret_access_key.unwrap_or_default().trim();
        if access_key_id.is_empty() || secret_access_key.is_empty() {
            bail!(
                "Ark Agent Plan model discovery requires Volcengine Access Key ID and Secret Access Key. The API key authenticates inference requests but cannot access the account model catalog."
            );
        }
        let payload = fetch_ark_agent_plan_catalog(
            &parsed_base_url,
            access_key_id,
            secret_access_key,
            catalog_edition,
        )
        .await?;
        if parse_remote_models(&payload).is_empty() {
            bail!("provider returned no models");
        }
        return Ok(payload);
    }
    if parsed_base_url.scheme() != "http" && parsed_base_url.scheme() != "https" {
        bail!("base URL must use http or https");
    }
    if api_key.is_empty() {
        bail!("API key is required");
    }

    let protocol = resolve_remote_protocol(api_protocol);
    let session_id = uuid::Uuid::new_v4().to_string();
    let payload = match fetch_catalog_with_protocol(base_url, api_key, protocol, &session_id).await
    {
        Ok(payload) => payload,
        Err(error)
            if api_protocol.trim().is_empty() && catalog_error_might_be_header_style(&error) =>
        {
            fetch_catalog_with_protocol(base_url, api_key, ApiProtocol::Anthropic, &session_id)
                .await?
        }
        Err(error) => return Err(error),
    };
    let models = parse_remote_models(&payload);
    if models.is_empty() {
        bail!("provider returned no models");
    }
    Ok(payload)
}

fn is_ark_agent_plan_endpoint(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    host.starts_with("ark.")
        && host.ends_with(".volces.com")
        && url.path().trim_end_matches('/').ends_with("/api/plan/v3")
}

async fn fetch_ark_agent_plan_catalog(
    base_url: &Url,
    access_key_id: &str,
    secret_access_key: &str,
    edition: &str,
) -> Result<Value> {
    let region = base_url
        .host_str()
        .and_then(|host| host.strip_prefix("ark."))
        .and_then(|host| host.strip_suffix(".volces.com"))
        .filter(|region| !region.is_empty())
        .context("unable to determine Volcengine region from Ark endpoint")?;
    let mut endpoint = Url::parse(&format!("https://ark.{region}.volcengineapi.com/"))?;
    endpoint
        .query_pairs_mut()
        .append_pair("Action", ARK_PLAN_ACTION)
        .append_pair("Version", ARK_PLAN_VERSION);
    let body = serde_json::to_vec(&serde_json::json!({
        "Edition": if edition == "enterprise" { "enterprise" } else { "personal" }
    }))?;
    let timestamp = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    let mut headers = ark_plan_request_headers(
        &endpoint,
        &body,
        region,
        access_key_id,
        secret_access_key,
        &timestamp,
    )?;
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    let client = crate::http::client();
    let response = crate::http::send_with_retry_timeout(
        "Ark Agent Plan model catalog",
        REQUEST_TIMEOUT,
        || {
            client
                .post(endpoint.clone())
                .headers(headers.clone())
                .body(body.clone())
                .timeout(REQUEST_TIMEOUT)
        },
    )
    .await
    .context("failed to fetch Ark Agent Plan model catalog")?;
    parse_catalog_response(response).await
}

fn ark_plan_request_headers(
    endpoint: &Url,
    body: &[u8],
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
    timestamp: &str,
) -> Result<HeaderMap> {
    let host = endpoint.host_str().context("Ark catalog URL has no host")?;
    let date = timestamp
        .get(..8)
        .context("invalid Volcengine request timestamp")?;
    let payload_hash = sha256_hex(body);
    let canonical_headers = format!(
        "content-type:application/json\nhost:{host}\nx-content-sha256:{payload_hash}\nx-date:{timestamp}\n"
    );
    let canonical_request = format!(
        "POST\n/\nAction={ARK_PLAN_ACTION}&Version={ARK_PLAN_VERSION}\n{canonical_headers}\n{ARK_PLAN_SIGNED_HEADERS}\n{payload_hash}"
    );
    let credential_scope = format!("{date}/{region}/{ARK_PLAN_SERVICE}/request");
    let string_to_sign = format!(
        "HMAC-SHA256\n{timestamp}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let date_key = hmac_sha256(secret_access_key.as_bytes(), date.as_bytes())?;
    let region_key = hmac_sha256(&date_key, region.as_bytes())?;
    let service_key = hmac_sha256(&region_key, ARK_PLAN_SERVICE.as_bytes())?;
    let signing_key = hmac_sha256(&service_key, b"request")?;
    let signature = hex(&hmac_sha256(&signing_key, string_to_sign.as_bytes())?);
    let authorization = format!(
        "HMAC-SHA256 Credential={access_key_id}/{credential_scope}, SignedHeaders={ARK_PLAN_SIGNED_HEADERS}, Signature={signature}"
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-date",
        HeaderValue::from_str(timestamp).context("invalid Volcengine request timestamp")?,
    );
    headers.insert(
        "x-content-sha256",
        HeaderValue::from_str(&payload_hash).context("invalid Ark catalog payload hash")?,
    );
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&authorization).context("invalid Volcengine authorization")?,
    );
    Ok(headers)
}

fn hmac_sha256(key: &[u8], value: &[u8]) -> Result<Vec<u8>> {
    let mut mac = HmacSha256::new_from_slice(key).context("invalid HMAC key")?;
    mac.update(value);
    Ok(mac.finalize().into_bytes().to_vec())
}

fn sha256_hex(value: &[u8]) -> String {
    hex(&Sha256::digest(value))
}

fn hex(value: &[u8]) -> String {
    value.iter().map(|byte| format!("{byte:02x}")).collect()
}

async fn fetch_catalog_with_protocol(
    base_url: &str,
    api_key: &str,
    protocol: ApiProtocol,
    session_id: &str,
) -> Result<Value> {
    let endpoint = reqwest::Url::parse(&remote_models_url(base_url, protocol)?)?;
    let mut headers = crate::http::session_headers(&endpoint, Some(session_id))?;
    if protocol == ApiProtocol::Anthropic {
        headers.insert(
            "x-api-key",
            HeaderValue::from_str(api_key).context("invalid API key")?,
        );
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {api_key}")).context("invalid API key")?,
        );
        headers.insert(
            "anthropic-version",
            HeaderValue::from_static(ANTHROPIC_VERSION),
        );
    } else {
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {api_key}")).context("invalid API key")?,
        );
    }

    let client = crate::http::client();
    let response =
        crate::http::send_with_retry_timeout("provider model catalog", REQUEST_TIMEOUT, || {
            client
                .get(endpoint.clone())
                .headers(headers.clone())
                .timeout(REQUEST_TIMEOUT)
        })
        .await
        .context("failed to fetch provider models")?;
    parse_catalog_response(response).await
}

async fn parse_catalog_response(response: Response) -> Result<Value> {
    let status = response.status();
    let body = response
        .text()
        .await
        .context("failed to read provider model response")?;
    if !status.is_success() {
        let detail = response_error_message(&body);
        return Err(CatalogHttpError { status, detail }.into());
    }
    serde_json::from_str(&body).context("provider returned invalid JSON")
}

fn catalog_error_might_be_header_style(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<CatalogHttpError>()
        .is_some_and(|error| matches!(error.status.as_u16(), 401 | 403 | 404 | 405))
}

#[derive(Debug)]
struct CatalogHttpError {
    status: StatusCode,
    detail: String,
}

impl fmt::Display for CatalogHttpError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.detail.is_empty() {
            write!(
                formatter,
                "provider model request failed with HTTP {}",
                self.status
            )
        } else {
            write!(
                formatter,
                "provider model request failed with HTTP {}: {}",
                self.status, self.detail
            )
        }
    }
}

impl Error for CatalogHttpError {}

/// 归一化存储的 apiProtocol：两个 OpenAI 协议共用 Bearer 鉴权的 /models，
/// 不做 base URL 猜测（自动探测在 detect.rs 完成后才落库）。
fn resolve_remote_protocol(explicit: &str) -> ApiProtocol {
    ApiProtocol::from_stored(explicit)
}

fn remote_models_url(base_url: &str, protocol: ApiProtocol) -> Result<String> {
    let mut url = reqwest::Url::parse(base_url).context("invalid base URL")?;
    if url.scheme() != "http" && url.scheme() != "https" {
        bail!("base URL must use http or https");
    }

    let path = url.path().trim_end_matches('/');
    let models_path = if protocol == ApiProtocol::Anthropic && !path.ends_with("/v1") {
        format!("{path}/v1/models")
    } else {
        format!("{path}/models")
    };
    url.set_path(&models_path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string())
}

pub fn parse_remote_models(payload: &Value) -> Vec<String> {
    let entries = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.get("models").and_then(Value::as_array))
        .or_else(|| payload.pointer("/Result/Datas").and_then(Value::as_array));
    let mut models = BTreeSet::new();
    for entry in entries.into_iter().flatten() {
        let id = entry
            .as_str()
            .or_else(|| entry.get("id").and_then(Value::as_str))
            .or_else(|| entry.get("slug").and_then(Value::as_str))
            .or_else(|| entry.get("ModelID").and_then(Value::as_str))
            .map(str::trim)
            .unwrap_or_default();
        if !id.is_empty() {
            models.insert(id.to_string());
        }
    }
    models.into_iter().collect()
}

pub(crate) fn response_error_message(body: &str) -> String {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let message = parsed
        .as_ref()
        .and_then(|value| {
            value
                .pointer("/error/message")
                .or_else(|| value.get("message"))
                .and_then(Value::as_str)
        })
        .unwrap_or(body)
        .trim();
    message.chars().take(300).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn serve_once(
        body: &'static str,
        status: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0u8; 8192];
            let size = socket.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..size]).into_owned();
            let response = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            request
        });
        (format!("http://{address}"), server)
    }

    #[tokio::test]
    async fn fetches_openai_models_with_bearer_auth_and_normalizes_results() {
        let (base_url, server) = serve_once(
            r#"{"data":[{"id":"z-model"},{"id":"a-model"},{"id":"a-model"},{"id":" "}]}"#,
            "200 OK",
        )
        .await;
        let models = fetch_remote_models(&format!("{base_url}/v1"), "secret", "openai")
            .await
            .unwrap();
        let request = server.await.unwrap();

        assert!(request.starts_with("GET /v1/models HTTP/1.1"));
        assert!(request
            .to_ascii_lowercase()
            .contains("authorization: bearer secret"));
        assert_eq!(models, vec!["a-model", "z-model"]);
    }

    #[tokio::test]
    async fn returns_catalog_payload_for_host_metadata_parsing() {
        let (base_url, server) = serve_once(
            r#"{"data":[{"id":"glm-5.3","supported_reasoning_levels":["low","high"],"context_window":1048576}]}"#,
            "200 OK",
        )
        .await;
        let catalog = fetch_remote_catalog(
            &base_url,
            "secret",
            "openai-responses",
            None,
            None,
            "personal",
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(catalog["data"][0]["id"], "glm-5.3");
        assert_eq!(parse_remote_models(&catalog), vec!["glm-5.3"]);
    }

    #[tokio::test]
    async fn fetches_anthropic_models_without_duplicating_v1() {
        let (base_url, server) = serve_once(
            r#"{"data":[{"type":"model","id":"claude-sonnet"}]}"#,
            "200 OK",
        )
        .await;
        let models =
            fetch_remote_models(&format!("{base_url}/v1"), "anthropic-secret", "anthropic")
                .await
                .unwrap();
        let request = server.await.unwrap().to_ascii_lowercase();

        assert!(request.starts_with("get /v1/models http/1.1"));
        assert!(request.contains("x-api-key:"));
        assert!(request.contains("authorization: bearer anthropic-secret"));
        assert!(request.contains("anthropic-version: 2023-06-01"));
        assert_eq!(models, vec!["claude-sonnet"]);
    }

    #[tokio::test]
    async fn openai_responses_protocol_uses_bearer_model_catalog() {
        let (base_url, server) = serve_once(r#"{"data":[{"id":"gpt-5.1"}]}"#, "200 OK").await;
        let models = fetch_remote_models(&format!("{base_url}/v1"), "secret", "openai-responses")
            .await
            .unwrap();
        let request = server.await.unwrap();

        assert!(request.starts_with("GET /v1/models HTTP/1.1"));
        assert!(request
            .to_ascii_lowercase()
            .contains("authorization: bearer secret"));
        assert_eq!(models, vec!["gpt-5.1"]);
    }

    #[tokio::test]
    async fn includes_provider_error_message() {
        let (base_url, server) = serve_once(
            r#"{"error":{"message":"invalid credentials"}}"#,
            "401 Unauthorized",
        )
        .await;
        let error = fetch_remote_models(&base_url, "bad-key", "openai")
            .await
            .unwrap_err()
            .to_string();
        server.await.unwrap();

        assert!(error.contains("401 Unauthorized"));
        assert!(error.contains("invalid credentials"));
        assert!(!error.contains("bad-key"));
    }

    #[tokio::test]
    async fn auto_catalog_falls_back_to_anthropic_headers_after_auth_style_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, body) in [
                (
                    "401 Unauthorized",
                    r#"{"error":{"message":"use x-api-key"}}"#,
                ),
                ("200 OK", r#"{"data":[{"id":"claude-sonnet"}]}"#),
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = vec![0u8; 8192];
                let size = socket.read(&mut request).await.unwrap();
                requests.push(String::from_utf8_lossy(&request[..size]).into_owned());
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        });

        let catalog = fetch_remote_catalog(
            &format!("http://{address}"),
            "secret",
            "",
            None,
            None,
            "personal",
        )
        .await
        .unwrap();
        let requests = server.await.unwrap();

        assert!(requests[0].starts_with("GET /models HTTP/1.1"));
        assert!(requests[0]
            .to_ascii_lowercase()
            .contains("authorization: bearer secret"));
        assert!(requests[1].starts_with("GET /v1/models HTTP/1.1"));
        assert!(requests[1]
            .to_ascii_lowercase()
            .contains("x-api-key: secret"));
        assert!(requests[1]
            .to_ascii_lowercase()
            .contains("authorization: bearer secret"));
        assert!(requests[1]
            .to_ascii_lowercase()
            .contains("anthropic-version: 2023-06-01"));
        assert_eq!(catalog["data"][0]["id"], "claude-sonnet");
    }

    #[tokio::test]
    async fn ark_agent_plan_catalog_requires_account_credentials_not_inference_key() {
        let error = fetch_remote_catalog(
            "https://ark.cn-beijing.volces.com/api/plan/v3",
            "inference-api-key",
            "openai-responses",
            None,
            None,
            "personal",
        )
        .await
        .unwrap_err()
        .to_string();

        assert!(error.contains("Access Key ID and Secret Access Key"));
        assert!(error.contains("cannot access the account model catalog"));
    }

    #[test]
    fn signs_ark_agent_plan_catalog_requests_with_volcengine_hmac_headers() {
        let endpoint = Url::parse(
            "https://ark.cn-beijing.volcengineapi.com/?Action=ListArkAgentPlanModel&Version=2024-01-01",
        )
        .unwrap();
        let headers = ark_plan_request_headers(
            &endpoint,
            br#"{"Edition":"personal"}"#,
            "cn-beijing",
            "test-access-key-id",
            "secret-access-key",
            "20261209T000000Z",
        )
        .unwrap();
        let authorization = headers[AUTHORIZATION].to_str().unwrap();

        assert_eq!(headers["x-date"], "20261209T000000Z");
        assert_eq!(
            headers["x-content-sha256"],
            sha256_hex(br#"{"Edition":"personal"}"#)
        );
        assert!(authorization.starts_with("HMAC-SHA256 Credential=test-access-key-id/"));
        assert!(authorization.contains("SignedHeaders=content-type;host;x-content-sha256;x-date"));
        assert_eq!(authorization.split("Signature=").nth(1).unwrap().len(), 64);
    }

    #[test]
    fn parses_ark_agent_plan_catalog_model_ids() {
        let catalog = serde_json::json!({
            "Result": {
                "Datas": [
                    { "ModelID": "glm-5.3" },
                    { "ModelID": "kimi-k3" },
                    { "ModelID": "glm-5.3" }
                ]
            }
        });

        assert_eq!(parse_remote_models(&catalog), vec!["glm-5.3", "kimi-k3"]);
    }
}
