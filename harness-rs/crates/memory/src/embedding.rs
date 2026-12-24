//! 远程 embedding 供应商适配（design §7）。
//!
//! 模型权重永不落盘、不进安装包：向量由供应商 API 生成，数据库只保存
//! 指纹（维度、距离、输入模板、预处理版本）。所有实现仅把文本转换为
//! `Vec<f32>`，供 `VectorIndex` 与召回流程使用。

use anyhow::{anyhow, Context as _, Result};
use async_trait::async_trait;
use serde_json::json;

/// 当前文本预处理契约；变更必须建立新 generation（design §7.5）。
pub const EMBEDDING_PREPROCESS_VERSION: &str = "pp-v2-typed-redaction";

// Queue claims are not API batches. Some compatible embedding endpoints accept
// only ten inputs per HTTP request, regardless of their per-text token limit.
const DEFAULT_REQUEST_BATCH_SIZE: usize = 10;

#[derive(Debug)]
struct EmbeddingHttpError {
    status: reqwest::StatusCode,
    diagnostic: Option<&'static str>,
    smaller_batch_size: Option<usize>,
}

impl std::fmt::Display for EmbeddingHttpError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "embedding request failed ({})", self.status)?;
        if let Some(diagnostic) = self.diagnostic {
            write!(formatter, ": {diagnostic}")?;
        }
        Ok(())
    }
}

impl std::error::Error for EmbeddingHttpError {}

impl EmbeddingHttpError {
    fn from_response(status: reqwest::StatusCode, body: &str, attempted: usize) -> Self {
        // A gateway can echo its entire request in *any* error field, even
        // the error code. Only static diagnostics may reach the queue or UI.
        let payload = serde_json::from_str::<serde_json::Value>(body).ok();
        let message = payload
            .as_ref()
            .and_then(|value| value.pointer("/error/message"))
            .and_then(|value| value.as_str())
            .unwrap_or(body);
        let diagnostic = [
            "InvalidSubscription",
            "InvalidApiKey",
            "InvalidParameter",
            "ModelNotFound",
            "insufficient_quota",
            "invalid API key",
            "rate limit exceeded",
            "invalid model",
            "input token limit exceeded",
            "input limit exceeded",
            "internal server error",
        ]
        .into_iter()
        .find(|code| body.contains(code));
        Self {
            status,
            diagnostic,
            smaller_batch_size: Self::batch_limit(status, message, attempted),
        }
    }

    fn batch_limit(status: reqwest::StatusCode, message: &str, attempted: usize) -> Option<usize> {
        if attempted <= 1 {
            return None;
        }
        if status == reqwest::StatusCode::PAYLOAD_TOO_LARGE {
            return Some(attempted / 2);
        }
        if status != reqwest::StatusCode::BAD_REQUEST {
            return None;
        }
        // Only adapt to an explicit *input count* limit. Token/context limits,
        // invalid models, authentication failures and rate limits must keep
        // their original error instead of multiplying billable requests.
        static LIMIT: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let captures = LIMIT
            .get_or_init(|| {
                regex::Regex::new(r"(?i)\binput limit exceeded:\s*max\s+(\d+),\s*got\s+(\d+)")
                    .expect("embedding input-count limit pattern")
            })
            .captures(message)?;
        let max = captures[1].parse::<usize>().ok()?;
        let got = captures[2].parse::<usize>().ok()?;
        (got == attempted && max > 0 && max < attempted).then_some(max)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct EmbeddingModelDescriptor {
    pub provider_id: String,
    pub model_id: String,
    pub dimensions: u32,
    pub distance: String,
    pub normalized: bool,
    pub preprocess_version: String,
}

/// 供应商 embedding 客户端的最小接口。
#[async_trait]
pub trait EmbeddingProvider: Send + Sync {
    fn descriptor(&self) -> EmbeddingModelDescriptor;
    async fn embed_documents(&self, texts: &[String]) -> Result<Vec<Vec<f32>>>;
    async fn embed_query(&self, text: &str) -> Result<Vec<f32>> {
        let vectors = self
            .embed_documents(std::slice::from_ref(&text.to_string()))
            .await?;
        vectors
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("empty embedding response"))
    }
    async fn health(&self) -> Result<u32> {
        let vectors = self.embed_documents(&["health check".to_string()]).await?;
        let length = vectors
            .first()
            .map(|vector| vector.len() as u32)
            .unwrap_or(0);
        Ok(length)
    }
}

fn apply_prefix(text: &str, prefix: Option<&str>) -> String {
    let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match prefix {
        Some(prefix) if !normalized.starts_with(prefix) => format!("{prefix}{normalized}"),
        _ => normalized,
    }
}

/// 离线开发与测试用确定性 embedding。与 TypeScript 侧的
/// `FakeEmbeddingService` 使用同一套分词 + FNV-1a 桶哈希 + L2 归一化，
/// 两端的测试数据行为一致。
pub struct FakeEmbeddingProvider {
    dimensions: u32,
}

impl FakeEmbeddingProvider {
    pub fn new(dimensions: u32) -> Self {
        Self {
            dimensions: dimensions.max(1),
        }
    }

    fn embed(&self, text: &str) -> Vec<f32> {
        let mut vector = vec![0f32; self.dimensions as usize];
        let normalized = text.to_lowercase();
        let mut tokens: Vec<String> = regex::Regex::new(r"[\p{L}\p{N}_-]+")
            .map(|expression| {
                expression
                    .find_iter(&normalized)
                    .map(|matched| matched.as_str().to_string())
                    .collect()
            })
            .unwrap_or_default();
        let compact: String = normalized
            .chars()
            .filter(|character| character.is_alphanumeric())
            .collect();
        let characters: Vec<char> = compact.chars().collect();
        if characters
            .iter()
            .any(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        {
            for window in characters.windows(2) {
                tokens.push(window.iter().collect());
            }
        }
        for token in &tokens {
            let bucket = fnv1a_hash(token) % self.dimensions as u64;
            vector[bucket as usize] += 1.0;
        }
        let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
        if norm > 0.0 {
            for value in &mut vector {
                *value /= norm;
            }
        }
        vector
    }
}

fn fnv1a_hash(token: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in token.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[async_trait]
impl EmbeddingProvider for FakeEmbeddingProvider {
    fn descriptor(&self) -> EmbeddingModelDescriptor {
        EmbeddingModelDescriptor {
            provider_id: "fake".into(),
            model_id: "fake-embedding".into(),
            dimensions: self.dimensions,
            distance: "cosine".into(),
            normalized: true,
            preprocess_version: EMBEDDING_PREPROCESS_VERSION.into(),
        }
    }

    async fn embed_documents(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        Ok(texts.iter().map(|text| self.embed(text)).collect())
    }
}

fn normalize_embeddings_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/embeddings") {
        return trimmed.to_string();
    }
    if let Some(stripped) = trimmed.strip_suffix("/chat/completions") {
        return format!("{stripped}/embeddings");
    }
    format!("{trimmed}/embeddings")
}

/// OpenAI 兼容 `/embeddings` 客户端（design §7.2/§7.4）。
pub struct OpenAIEmbeddingProvider {
    pub provider_id: String,
    pub base_url: String,
    pub api_key: String,
    pub model_id: String,
    pub dimensions: Option<u32>,
    pub distance: String,
    pub normalized: bool,
    pub query_prefix: Option<String>,
    pub document_prefix: Option<String>,
    privacy_store: Option<std::sync::Arc<super::Store>>,
    request_guard: Option<Box<dyn Fn() -> Result<()> + Send + Sync>>,
    client: reqwest::Client,
}

impl OpenAIEmbeddingProvider {
    pub fn new(
        provider_id: &str,
        base_url: &str,
        api_key: &str,
        model_id: &str,
        dimensions: Option<u32>,
        distance: Option<&str>,
        normalized: bool,
        query_prefix: Option<&str>,
        document_prefix: Option<&str>,
    ) -> Self {
        Self {
            provider_id: provider_id.to_string(),
            base_url: base_url.to_string(),
            api_key: api_key.to_string(),
            model_id: model_id.to_string(),
            dimensions,
            distance: distance.unwrap_or("cosine").to_string(),
            normalized,
            query_prefix: query_prefix.map(str::to_string),
            document_prefix: document_prefix.map(str::to_string),
            privacy_store: None,
            request_guard: None,
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(std::time::Duration::from_secs(10))
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .expect("embedding HTTP client"),
        }
    }

    pub(super) fn with_runtime(
        mut self,
        store: std::sync::Arc<super::Store>,
        guard: impl Fn() -> Result<()> + Send + Sync + 'static,
    ) -> Self {
        self.privacy_store = Some(store);
        self.request_guard = Some(Box::new(guard));
        self
    }

    async fn request_embeddings(&self, mut inputs: Vec<String>) -> Result<Vec<Vec<f32>>> {
        // Protect the entire prefixed request before splitting it. A secret
        // may be labeled in the last batch and repeated in the first. Keep
        // only the protected copy for retries, regardless of chat settings.
        if let Some(store) = &self.privacy_store {
            store.protect_embedding_inputs(&mut inputs)?;
        } else {
            super::privacy::mask_embedding_batch(&mut inputs, Vec::new())?;
        }
        let mut vectors = Vec::with_capacity(inputs.len());
        let mut offset = 0;
        let mut batch_size = DEFAULT_REQUEST_BATCH_SIZE;
        while offset < inputs.len() {
            let count = batch_size.min(inputs.len() - offset);
            let result = self
                .request_embedding_batch(&inputs[offset..offset + count])
                .await;
            if let Some(guard) = &self.request_guard {
                guard()?;
            }
            match result {
                Ok(batch) => {
                    // Each response uses request-local indices; append only
                    // after validating/sorting that batch against its inputs.
                    vectors.extend(batch);
                    offset += count;
                }
                Err(error) => {
                    let smaller = error
                        .downcast_ref::<EmbeddingHttpError>()
                        .and_then(|error| error.smaller_batch_size);
                    let Some(smaller) = smaller else {
                        return Err(error);
                    };
                    tracing::warn!(
                        attempted = count,
                        batch_size = smaller,
                        "embedding batch too large; retrying with fewer inputs"
                    );
                    // Retry only the failed range. The limit strictly shrinks,
                    // so even a single oversized text cannot cause a loop.
                    batch_size = smaller;
                }
            }
        }
        Ok(vectors)
    }

    async fn request_embedding_batch(&self, inputs: &[String]) -> Result<Vec<Vec<f32>>> {
        let url = normalize_embeddings_base_url(&self.base_url);
        if url.is_empty() {
            return Err(anyhow!("embedding base url is empty"));
        }
        let body = json!({ "model": self.model_id, "input": inputs });
        if let Some(guard) = &self.request_guard {
            guard()?;
        }
        let response = self
            .client
            .post(&url)
            .bearer_auth(&self.api_key)
            .json(&body)
            .send()
            .await
            .map_err(reqwest::Error::without_url)
            .context("embedding request failed")?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(EmbeddingHttpError::from_response(status, &body, inputs.len()).into());
        }
        let payload: serde_json::Value = response
            .json()
            .await
            .map_err(reqwest::Error::without_url)
            .context("embedding response is not JSON")?;
        let data = payload
            .get("data")
            .and_then(|value| value.as_array())
            .ok_or_else(|| anyhow!("embedding response has no data array"))?;
        if data.len() != inputs.len() {
            return Err(anyhow!(
                "embedding response count mismatch: expected {}, got {}",
                inputs.len(),
                data.len()
            ));
        }
        let mut indexed: Vec<(usize, Vec<f32>)> = data
            .iter()
            .enumerate()
            .map(|(position, item)| {
                let index = item
                    .get("index")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(position as u64) as usize;
                let values = item
                    .get("embedding")
                    .and_then(|value| value.as_array())
                    .ok_or_else(|| anyhow!("embedding entry {index} has no array"))?;
                if values.is_empty() {
                    return Err(anyhow!("embedding entry {index} is empty"));
                }
                let mut vector = vec![0f32; values.len()];
                for (slot, value) in vector.iter_mut().zip(values) {
                    *slot = value
                        .as_f64()
                        .filter(|value| value.is_finite())
                        .ok_or_else(|| anyhow!("embedding entry {index} has a non-numeric value"))?
                        as f32;
                    if !slot.is_finite() {
                        return Err(anyhow!("embedding entry {index} has a non-finite value"));
                    }
                }
                Ok((index, vector))
            })
            .collect::<Result<Vec<_>>>()?;
        indexed.sort_by_key(|(index, _)| *index);
        if indexed
            .iter()
            .enumerate()
            .any(|(expected, (actual, _))| expected != *actual)
        {
            return Err(anyhow!(
                "embedding response indices must cover each input exactly once"
            ));
        }
        Ok(indexed.into_iter().map(|(_, vector)| vector).collect())
    }
}

#[async_trait]
impl EmbeddingProvider for OpenAIEmbeddingProvider {
    fn descriptor(&self) -> EmbeddingModelDescriptor {
        EmbeddingModelDescriptor {
            provider_id: self.provider_id.clone(),
            model_id: self.model_id.clone(),
            dimensions: self.dimensions.unwrap_or(0),
            distance: self.distance.clone(),
            normalized: self.normalized,
            preprocess_version: EMBEDDING_PREPROCESS_VERSION.into(),
        }
    }

    async fn embed_query(&self, text: &str) -> Result<Vec<f32>> {
        let inputs = vec![apply_prefix(text, self.query_prefix.as_deref())];
        self.request_embeddings(inputs)
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("empty query embedding response"))
    }

    async fn embed_documents(&self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let inputs: Vec<String> = texts
            .iter()
            .map(|text| apply_prefix(text, self.document_prefix.as_deref()))
            .collect();
        self.request_embeddings(inputs).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embeddings_url_follows_chat_provider_conventions() {
        assert_eq!(
            normalize_embeddings_base_url("https://api.example.com/v1"),
            "https://api.example.com/v1/embeddings"
        );
        assert_eq!(
            normalize_embeddings_base_url("https://api.example.com/v1/"),
            "https://api.example.com/v1/embeddings"
        );
        assert_eq!(
            normalize_embeddings_base_url("https://api.example.com/v1/chat/completions"),
            "https://api.example.com/v1/embeddings"
        );
        assert_eq!(
            normalize_embeddings_base_url("https://api.example.com/v1/embeddings"),
            "https://api.example.com/v1/embeddings"
        );
    }

    #[tokio::test]
    async fn fake_embeddings_are_deterministic_and_normalized() {
        let provider = FakeEmbeddingProvider::new(64);
        let vectors = provider
            .embed_documents(&[
                "用户喜欢先看到结论".into(),
                "用户喜欢先看到结论".into(),
                "SQLite 存储项目数据".into(),
            ])
            .await
            .unwrap();
        assert_eq!(vectors[0], vectors[1]);
        let norm: f32 = vectors[0].iter().map(|v| v * v).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-4);
        let query = provider.embed_query("用户喜欢先看到结论").await.unwrap();
        let same: f32 = query.iter().zip(&vectors[0]).map(|(a, b)| a * b).sum();
        let other: f32 = query.iter().zip(&vectors[2]).map(|(a, b)| a * b).sum();
        assert!(
            same > other,
            "similar text must score higher than unrelated text"
        );
    }
}
