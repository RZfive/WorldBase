use crate::{Tool, ToolServices};
use anyhow::{anyhow, bail, ensure, Result};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::time::Duration;

const HOST_REQUEST: &str = "creative.media.generate";
const VIDEO_RATIOS: &[&str] = &["adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
const VIDEO_RESOLUTIONS: &[&str] = &["480p", "720p", "1080p"];
const SPEECH_VOICES: &[&str] = &["alloy", "nova", "onyx", "shimmer", "echo", "fable"];
const VIDEO_PROMPT_LIMIT: usize = 2000;
const SPEECH_TEXT_LIMIT: usize = 4096;
const MAX_REFERENCE_IMAGES: usize = 9;
const MIN_VIDEO_DURATION: u8 = 4;
const MAX_VIDEO_DURATION: u8 = 12;
const MAX_VIDEO_SEED: i64 = u32::MAX as i64;
const STUDIO_ID_PATTERN: &str = "^[A-Za-z0-9_-]{1,128}$";

#[derive(Clone, Copy)]
pub(crate) enum MediaGenerationTool {
    Video,
    Audio,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MediaInput {
    prompt: String,
    provider_id: Option<String>,
    model: Option<String>,
    title: Option<String>,
    duration: Option<u8>,
    ratio: Option<String>,
    resolution: Option<String>,
    seed: Option<i64>,
    generate_audio: Option<bool>,
    first_frame_id: Option<String>,
    last_frame_id: Option<String>,
    reference_image_ids: Option<Vec<String>>,
    voice: Option<String>,
}

fn valid_studio_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

impl MediaGenerationTool {
    fn kind(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Audio => "audio",
        }
    }

    fn prompt_limit(self) -> usize {
        match self {
            Self::Video => VIDEO_PROMPT_LIMIT,
            Self::Audio => SPEECH_TEXT_LIMIT,
        }
    }

    fn model_limit(self) -> usize {
        match self {
            Self::Video => 200,
            Self::Audio => 256,
        }
    }

    fn payload(self, input: Value) -> Result<Value> {
        let mut input: MediaInput = serde_json::from_value(input)?;
        input.prompt = input.prompt.trim().to_string();
        let prompt_length = match self {
            Self::Video => input.prompt.chars().count(),
            Self::Audio => input.prompt.encode_utf16().count(),
        };
        ensure!(
            (1..=self.prompt_limit()).contains(&prompt_length),
            "prompt must contain 1–{} characters",
            self.prompt_limit()
        );
        for (name, value, max_length) in [
            ("providerId", &mut input.provider_id, 200),
            ("model", &mut input.model, self.model_limit()),
            ("title", &mut input.title, 160),
        ] {
            if let Some(value) = value {
                let text = value.trim();
                ensure!(
                    !text.is_empty()
                        && text.encode_utf16().count() <= max_length
                        && !text.chars().any(char::is_control),
                    "invalid {name}"
                );
                *value = text.to_string();
            }
        }

        match self {
            Self::Video => {
                ensure!(
                    input.voice.is_none(),
                    "voice is only accepted by generate_audio"
                );
                if let Some(duration) = input.duration {
                    ensure!(
                        (MIN_VIDEO_DURATION..=MAX_VIDEO_DURATION).contains(&duration),
                        "duration must be an integer from {MIN_VIDEO_DURATION} to {MAX_VIDEO_DURATION} seconds"
                    );
                }
                if let Some(ratio) = input.ratio.as_deref() {
                    ensure!(VIDEO_RATIOS.contains(&ratio), "unsupported video ratio");
                }
                if let Some(resolution) = input.resolution.as_deref() {
                    ensure!(
                        VIDEO_RESOLUTIONS.contains(&resolution),
                        "unsupported video resolution"
                    );
                }
                if let Some(seed) = input.seed {
                    ensure!(
                        (-1..=MAX_VIDEO_SEED).contains(&seed),
                        "seed is out of range"
                    );
                }
                ensure!(
                    input.last_frame_id.is_none() || input.first_frame_id.is_some(),
                    "lastFrameId requires firstFrameId"
                );
                for id in [&input.first_frame_id, &input.last_frame_id]
                    .into_iter()
                    .flatten()
                {
                    ensure!(valid_studio_id(id), "invalid Studio library frame image ID");
                }
                if let Some(ids) = &input.reference_image_ids {
                    ensure!(
                        input.first_frame_id.is_none(),
                        "reference images cannot be mixed with frame images"
                    );
                    ensure!(
                        (1..=MAX_REFERENCE_IMAGES).contains(&ids.len())
                            && ids.iter().all(|id| valid_studio_id(id))
                            && ids.iter().collect::<HashSet<_>>().len() == ids.len(),
                        "referenceImageIds must contain 1–{MAX_REFERENCE_IMAGES} distinct Studio library image IDs"
                    );
                }
            }
            Self::Audio => {
                ensure!(
                    input.duration.is_none()
                        && input.ratio.is_none()
                        && input.resolution.is_none()
                        && input.seed.is_none()
                        && input.generate_audio.is_none()
                        && input.first_frame_id.is_none()
                        && input.last_frame_id.is_none()
                        && input.reference_image_ids.is_none(),
                    "video parameters are not accepted by generate_audio"
                );
                if let Some(voice) = input.voice.as_deref() {
                    ensure!(
                        SPEECH_VOICES.contains(&voice),
                        "unsupported narration voice"
                    );
                }
            }
        }

        let Value::Object(mut payload) = serde_json::to_value(input)? else {
            bail!("invalid creative media request")
        };
        payload.retain(|_, value| !value.is_null());
        payload.insert("kind".into(), json!(self.kind()));
        Ok(Value::Object(payload))
    }

    fn receipt(self, response: Value) -> Result<Value> {
        let error = response.get("error").and_then(Value::as_str);
        if response.get("kind").and_then(Value::as_str) != Some(self.kind()) {
            bail!(
                "{}",
                error.unwrap_or("invalid Creative Workbench media response")
            );
        }
        let status = response.get("status").and_then(Value::as_str).unwrap_or("");
        let id_key = match (self, status) {
            (Self::Video, "queued" | "running" | "success" | "error") => "jobId",
            (Self::Audio, "success") => "assetId",
            _ => bail!("invalid Creative Workbench media status"),
        };
        let id = response
            .get(id_key)
            .and_then(Value::as_str)
            .filter(|id| valid_studio_id(id))
            .ok_or_else(|| anyhow!("invalid Creative Workbench {id_key}"))?;
        let mut result = json!({ "ok": status != "error", "kind": self.kind(), "status": status });
        result[id_key] = json!(id);
        if status == "error" {
            result["error"] = json!(error.unwrap_or("Video generation failed."));
        } else {
            result["message"] = json!(if status == "success" {
                "The generated asset is available in the Creative Workbench asset library."
            } else {
                "The video is not finished. Track this job in the Creative Workbench task queue."
            });
        }
        Ok(result)
    }
}

#[async_trait]
impl Tool for MediaGenerationTool {
    fn name(&self) -> &str {
        match self {
            Self::Video => "generate_video",
            Self::Audio => "generate_audio",
        }
    }

    fn description(&self) -> &str {
        match self {
            Self::Video => "队列化生成一段视频并存入创作工作台的素材库。可使用素材库图片作为首尾帧或有序参考。返回任务 ID 和当前状态，不代表视频已经生成。",
            Self::Audio => "使用已配置的语音模型朗读文本，把生成的音频存入创作工作台素材库，并返回素材 ID。",
        }
    }

    fn input_schema(&self) -> Value {
        let mut properties = json!({
            "prompt": { "type": "string", "minLength": 1, "maxLength": self.prompt_limit(), "description": match self {
                Self::Video => "视频镜头描述，可包含运镜提示。",
                Self::Audio => "要朗读的原文，而非对语音生成的指令。",
            } },
            "providerId": { "type": "string", "minLength": 1, "maxLength": 200, "description": "已启用的供应商 ID；缺省时使用已配置的默认供应商。" },
            "model": { "type": "string", "minLength": 1, "maxLength": self.model_limit(), "description": "已配置的生成模型；不确定请省略。" },
            "title": { "type": "string", "minLength": 1, "maxLength": 160, "description": "素材标题。" },
        });
        match self {
            Self::Video => {
                properties["duration"] = json!({"type":"integer","minimum":MIN_VIDEO_DURATION,"maximum":MAX_VIDEO_DURATION,"description":"时长（秒）。"});
                properties["ratio"] = json!({"type":"string","enum":VIDEO_RATIOS});
                properties["resolution"] = json!({"type":"string","enum":VIDEO_RESOLUTIONS});
                properties["seed"] = json!({"type":"integer","minimum":-1,"maximum":MAX_VIDEO_SEED,"description":"模型支持时可设置随机种子；不确定请省略。"});
                properties["generateAudio"] = json!({"type":"boolean","description":"模型支持时生成同步声音；不确定请省略。"});
                properties["firstFrameId"] = json!({"type":"string","pattern":STUDIO_ID_PATTERN,"description":"首帧的素材库图片 ID，不接受路径、网址和 base64。"});
                properties["lastFrameId"] = json!({"type":"string","pattern":STUDIO_ID_PATTERN,"description":"尾帧的素材库图片 ID，仅在给定首帧时可用。"});
                properties["referenceImageIds"] = json!({"type":"array","minItems":1,"maxItems":MAX_REFERENCE_IMAGES,"uniqueItems":true,"items":{"type":"string","pattern":STUDIO_ID_PATTERN},"description":"按顺序填写素材库图片 ID，不能重复，也不能和首尾帧混用。"});
            }
            Self::Audio => properties["voice"] = json!({ "type": "string", "enum": SPEECH_VOICES }),
        }
        json!({ "type": "object", "properties": properties, "required": ["prompt"], "additionalProperties": false })
    }

    fn domain(&self) -> &str {
        "electron_host"
    }

    fn permission(&self) -> &str {
        "ask"
    }

    fn electron_native(&self) -> bool {
        true
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let mut payload = self.payload(input)?;
        services.store.redact_outbound("media", |mask| {
            for key in ["prompt", "title"] {
                if let Some(Value::String(text)) = payload.get_mut(key) {
                    mask.mask(text);
                }
            }
            Ok(())
        })?;
        let stream_id = services.current_stream.lock().unwrap().clone();
        let timeout = match self {
            Self::Video => Duration::from_secs(60),
            Self::Audio => Duration::from_secs(105),
        };
        let response = services
            .host
            .request(&stream_id, HOST_REQUEST, payload, timeout)
            .await?;
        self.receipt(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{builtin_tools, filter_tools};
    use worldbase_protocol::types::Capabilities;

    #[test]
    fn native_media_tools_are_host_only_and_require_permission() {
        let tools = builtin_tools();
        let mut electron = Capabilities::desktop();
        electron.platform = "electron".into();
        let visible = filter_tools(&tools, &electron);
        for name in ["generate_video", "generate_audio"] {
            let tool = visible.iter().find(|tool| tool.name() == name).unwrap();
            assert!(tool.electron_native());
            assert_eq!(tool.permission(), "ask");
            for capabilities in [Capabilities::desktop(), Capabilities::mobile("mobile-ios")] {
                assert!(filter_tools(&tools, &capabilities)
                    .iter()
                    .all(|tool| tool.name() != name));
            }
        }
    }

    #[test]
    fn media_payload_rejects_external_sources_and_mixed_modes() {
        let video = MediaGenerationTool::Video;
        for input in [
            json!({ "prompt": "Walk", "sourceDataUrl": "data:image/png;base64,AA" }),
            json!({ "prompt": "Walk", "firstFrameId": "https://example.com/image.png" }),
            json!({ "prompt": "Walk", "referenceImageIds": ["../image.png"] }),
            json!({ "prompt": "Walk", "referenceImageIds": ["asset-one", "asset-one"] }),
            json!({ "prompt": "Walk", "lastFrameId": "asset-one" }),
            json!({ "prompt": "Walk", "firstFrameId": "asset-one", "referenceImageIds": ["asset-two"] }),
            json!({ "prompt": "Walk", "duration": 13 }),
        ] {
            assert!(video.payload(input).is_err());
        }
        assert_eq!(
            video
                .payload(
                    json!({ "prompt": " Walk  ", "referenceImageIds": ["asset-two", "asset-one"] })
                )
                .unwrap(),
            json!({ "kind": "video", "prompt": "Walk", "referenceImageIds": ["asset-two", "asset-one"] })
        );
        assert!(MediaGenerationTool::Audio
            .payload(json!({ "prompt": "Hello", "seed": 2 }))
            .is_err());
        assert!(MediaGenerationTool::Audio
            .payload(json!({ "prompt": "Hello", "voice": "unknown" }))
            .is_err());
    }

    #[test]
    fn media_receipts_do_not_confuse_queued_video_with_a_completed_asset() {
        let video = MediaGenerationTool::Video;
        let queued = video
            .receipt(json!({ "kind": "video", "jobId": "job-one", "status": "queued" }))
            .unwrap();
        assert_eq!(queued["status"], "queued");
        assert_eq!(queued["jobId"], "job-one");
        assert!(queued.get("assetId").is_none());
        let failed = video.receipt(json!({ "kind": "video", "jobId": "job-two", "status": "error", "error": "Video generation failed." })).unwrap();
        assert_eq!(failed["ok"], false);
        assert!(MediaGenerationTool::Audio
            .receipt(json!({ "error": "Host is unavailable." }))
            .is_err());
        assert!(MediaGenerationTool::Audio
            .receipt(json!({ "kind": "audio", "assetId": "asset-one", "status": "queued" }))
            .is_err());
    }
}
