//! Learn narrowly scoped parameter repairs only after a successful image
//! decode. Never persist request data, generated content or server errors.
use super::{GeneratedImage, ImageParams, ImageRequestKind, ImageRequestOptions, ProviderEntry};
use crate::compat_store;
use serde::{Deserialize, Serialize};
use std::{
    io::Cursor,
    sync::{LazyLock, Mutex},
};

const FILE: &str = "image-compatibility.json";
const MAX_PROFILES: usize = 128;
const FIELDS: [&str; 5] = [
    "negative_prompt",
    "quality",
    "output_format",
    "response_format",
    "size",
];

static PROFILES: LazyLock<Mutex<Vec<Profile>>> =
    LazyLock::new(|| Mutex::new(compat_store::load(FILE)));

#[derive(Serialize, Deserialize, Clone, Default)]
struct Profile {
    key: String,
    changed: Vec<String>,
    size: Option<String>,
}

pub(super) struct ImageCompatibility {
    pub options: ImageRequestOptions,
    pub size: String,
    profile: Profile,
    dirty: bool,
}

impl ImageCompatibility {
    pub fn new(
        entry: &ProviderEntry,
        model: &str,
        kind: ImageRequestKind,
        params: &ImageParams<'_>,
        size: &str,
    ) -> Self {
        let mode = match kind {
            ImageRequestKind::Generation => "generation",
            ImageRequestKind::StandardEdit => "edit",
            ImageRequestKind::ArkEdit => "ark-edit",
        };
        let key = compat_store::fingerprint(&[
            "image-v1",
            &entry.id,
            entry.base_url.trim(),
            &entry.api_key,
            model,
            mode,
            size,
            params.size.unwrap_or_default(),
            params.aspect.unwrap_or_default(),
            params.resolution.unwrap_or_default(),
            params.quality.unwrap_or_default(),
            params.format.unwrap_or_default(),
            params.negative_prompt.unwrap_or_default(),
            &params.n.to_string(),
        ]);
        let mut state = Self {
            options: ImageRequestOptions::new(model, params, kind),
            size: size.to_string(),
            profile: Profile {
                key,
                ..Default::default()
            },
            dirty: false,
        };
        if let Ok(profiles) = PROFILES.lock() {
            if let Some(saved) = profiles.iter().find(|item| item.key == state.profile.key) {
                for field in saved.changed.iter().take(FIELDS.len()) {
                    state.apply(field, saved.size.as_deref());
                }
            }
        }
        state
    }

    fn apply(&mut self, field: &str, replacement: Option<&str>) -> bool {
        if self.profile.changed.iter().any(|s| s == field) {
            return false;
        }
        let changed = match field {
            "negative_prompt" => self.options.negative_prompt.take().is_some(),
            "quality" => self.options.quality.take().is_some(),
            "output_format" => self.options.output_format.take().is_some(),
            "response_format" => self.options.response_format.take().is_some(),
            "size" => {
                let Some(size) = replacement.filter(|s| compatible_size(&self.size, s)) else {
                    return false;
                };
                self.size = size.to_string();
                self.profile.size = Some(self.size.clone());
                true
            }
            _ => false,
        };
        if changed {
            self.profile.changed.push(field.to_string());
        }
        changed
    }

    /// Each optional field can be removed once and size changed once, across
    /// the entire operation (including a multi-image fan-out).
    pub fn repair(&mut self, status: reqwest::StatusCode, error: &str) -> bool {
        if !matches!(status.as_u16(), 400 | 422)
            || error.len() > 8192
            || self.profile.changed.len() >= FIELDS.len()
        {
            return false;
        }
        let error = error.to_ascii_lowercase();
        let Some(field) = rejected_field(&error) else {
            return false;
        };
        let next = if field == "size" {
            offered_size(&self.size, &error)
        } else {
            None
        };
        if !self.apply(field, next) {
            return false;
        }
        self.dirty = true;
        true
    }

    pub fn annotate(&self, images: &mut [GeneratedImage]) {
        for image in images {
            image.auto_repair.clone_from(&self.profile.changed);
            image.size = (!self.size.is_empty()).then(|| self.size.clone());
        }
    }

    pub async fn finish(self, images: Vec<GeneratedImage>) -> anyhow::Result<Vec<GeneratedImage>> {
        if !self.dirty || images.is_empty() {
            return Ok(images);
        }
        // Decode and disk I/O are blocking. Do not hold the shared cache
        // lock over image processing, HTTP calls or any await.
        Ok(tokio::task::spawn_blocking(move || {
            if images.iter().all(|img| usable_image(&img.bytes)) {
                if let Ok(mut profiles) = PROFILES.lock() {
                    profiles.retain(|p| p.key != self.profile.key);
                    profiles.insert(0, self.profile);
                    profiles.truncate(MAX_PROFILES);
                    compat_store::save(FILE, &*profiles);
                }
            }
            images
        })
        .await?)
    }
}

fn usable_image(bytes: &[u8]) -> bool {
    if bytes.len() > 48 * 1024 * 1024 {
        return false;
    }
    let Ok(mut reader) = image::io::Reader::new(Cursor::new(bytes)).with_guessed_format() else {
        return false;
    };
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    reader
        .decode()
        .is_ok_and(|img| img.width() > 0 && img.height() > 0)
}

fn contains_any(text: &str, patterns: &[&str]) -> bool {
    patterns.iter().any(|pattern| text.contains(pattern))
}

fn rejected_field(error: &str) -> Option<&'static str> {
    // A status alone is insufficient. Err on the side of preserving the
    // original failure if it may concern access, moderation or a paid job.
    let body = serde_json::from_str::<serde_json::Value>(error).ok();
    let param = body
        .as_ref()
        .and_then(|value| value.get("error").unwrap_or(value).get("param")?.as_str());
    let error = error.replace("invalid_request_error", "");
    if contains_any(
        &error,
        &[
            "auth",
            "api key",
            "api_key",
            "credential",
            "token",
            "permission",
            "forbidden",
            "denied",
            "bill",
            "quota",
            "insufficient",
            "balance",
            "price",
            "cost",
            "fee",
            "credit",
            "charge",
            "premium",
            "upgrade",
            "payment",
            "rate limit",
            "rate_limit",
            "safety",
            "unsafe",
            "moderation",
            "policy",
            "violation",
            "filter",
            "blocked",
            "nsfw",
            "accepted",
            "submitted",
            "queued",
            "in_progress",
            "created_at",
            "already",
            "pending",
            "processing",
            "running",
            "completed",
            "timed out",
            "timeout",
            "download",
            "invalid prompt",
            "invalid model",
            "model not found",
            "unsupported model",
            "task_id",
            "task id",
            "job id",
            "taskid",
            "job_id",
            "jobid",
            "generation_id",
            "generationid",
            "status_url",
            "result_url",
            "\"id\"",
            "\"data\"",
            "b64_json\":",
            "鉴权",
            "认证",
            "密钥",
            "权限",
            "余额",
            "额度",
            "计费",
            "扣费",
            "价格",
            "费用",
            "付费",
            "限流",
            "安全",
            "敏感",
            "违规",
            "审核",
            "受理",
            "排队",
            "已提交",
            "任务",
            "处理中",
            "超时",
            "下载",
        ],
    ) || !contains_any(
        &error,
        &[
            "unsupported",
            "not supported",
            "does not support",
            "unknown",
            "unrecognized",
            "invalid",
            "extra field",
            "extra_forbidden",
            "not permitted",
            "unexpected",
            "must be one of",
            "only supports",
            "不支持",
            "无效",
            "非法参数",
            "不合法",
            "不允许",
            "参数错误",
        ],
    ) {
        return None;
    }
    let mut candidates = FIELDS.into_iter().filter(|field| {
        (field.contains('_') && error.contains(&field.replace('_', " ")))
            || error
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .any(|word| word == *field)
            || (*field == "size" && error.contains("尺寸"))
    });
    let field = candidates.next()?;
    (candidates.next().is_none() && param.map_or(true, |name| name == field)).then_some(field)
}

fn dimensions(size: &str) -> Option<(u32, u32)> {
    let (w, h) = size.split_once('x')?;
    let w: u32 = w.parse().ok()?;
    let h: u32 = h.parse().ok()?;
    ((256..=16384).contains(&w) && (256..=16384).contains(&h) && size == format!("{w}x{h}"))
        .then_some((w, h))
}

// No default, rotation, square crop, dramatic rescale or larger billing tier.
// A candidate must be explicitly advertised by this provider for this error.
fn compatible_size(current: &str, next: &str) -> bool {
    let (Some((w, h)), Some((nw, nh))) = (dimensions(current), dimensions(next)) else {
        return false;
    };
    current != next
        && nw <= w.min(4096)
        && nh <= h.min(4096)
        && nw * 2 >= w
        && nh * 2 >= h
        && nw % 8 == 0
        && nh % 8 == 0
        && w.cmp(&h) == nw.cmp(&nh)
        && (nw * h).abs_diff(w * nh) * 5 <= w * nh
}

fn offered_size<'a>(current: &str, error: &'a str) -> Option<&'a str> {
    if contains_any(
        error,
        &[
            "file size",
            "input image",
            "reference",
            "upload",
            "文件大小",
            "参考图",
            "输入图",
        ],
    ) {
        return None;
    }
    let start = [
        "supported",
        "one of",
        "only supports",
        "allowed",
        "valid sizes",
        "valid values",
        "available",
        "可选",
        "支持",
        "允许",
    ]
    .iter()
    .filter_map(|marker| error.rfind(marker))
    .filter(|index| {
        !["un", "not ", "不"]
            .iter()
            .any(|negative| error[..*index].ends_with(negative))
    })
    .max()?;
    let (w, h) = dimensions(current)?;
    error[start..]
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|next| compatible_size(current, next))
        .min_by_key(|next| {
            let (nw, nh) = dimensions(next).unwrap();
            (
                (nw * h).abs_diff(w * nh) as u64 * 10000 / (w * nh) as u64,
                std::cmp::Reverse(nw * nh),
            )
        })
}
