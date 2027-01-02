//! Rust-native image inspection for local runs.
//!
//! Sources: a chat conversation's image attachment, a managed project/local
//! file, or the shared image-library mirror. A top-level `image_url` data URL
//! is recognized by the core agent loop and attached as a multimodal
//! observation.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use async_trait::async_trait;
use base64::Engine;
use serde_json::{json, Value};
use worldbase_protocol::types::{ChatContentPart, ToolVisibility};

use crate::{Tool, ToolServices};

const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_CONVERSATION_IMAGE_CHARS: usize = 32 * 1024 * 1024;
const MAX_ID_CHARS: usize = 200;
const MAX_PATH_CHARS: usize = 4096;

pub(crate) fn image_mime_from_data_url(url: &str) -> Option<&'static str> {
    let (header, data) = url.split_once(',')?;
    if data.trim().is_empty() {
        return None;
    }
    let header = header.trim().to_ascii_lowercase();
    let header = header.strip_prefix("data:")?.strip_suffix(";base64")?;
    match header {
        "image/png" => Some("image/png"),
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/gif" => Some("image/gif"),
        "image/webp" => Some("image/webp"),
        _ => None,
    }
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4e
        && bytes[3] == 0x47
        && bytes[4] == 0x0d
        && bytes[5] == 0x0a
        && bytes[6] == 0x1a
        && bytes[7] == 0x0a
    {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn decode_data_url_image(url: &str) -> Result<(&'static str, Vec<u8>)> {
    let _ = image_mime_from_data_url(url)
        .ok_or_else(|| anyhow::anyhow!("Only PNG, JPEG, GIF and WebP images are supported."))?;
    let (_, payload) = url
        .split_once(',')
        .ok_or_else(|| anyhow::anyhow!("The image attachment is not a valid data URL."))?;
    let payload = payload.trim();
    if payload.len() > ((MAX_IMAGE_BYTES as usize + 2) / 3) * 4 + 4 {
        bail!("The image exceeds the 10 MB limit.");
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|_| anyhow::anyhow!("The image attachment is not valid base64."))?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        bail!("The image exceeds the 10 MB limit.");
    }
    let mime = sniff_image_mime(&bytes)
        .ok_or_else(|| anyhow::anyhow!("Only PNG, JPEG, GIF and WebP images are supported."))?;
    Ok((mime, bytes))
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn optional_string(input: &Value, key: &str, max_chars: usize) -> Result<Option<String>> {
    let Some(raw) = input.get(key).filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let raw = raw
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("{key} must be a string"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_chars {
        bail!("{key} exceeds the maximum length of {max_chars} characters");
    }
    Ok(Some(trimmed.to_string()))
}

/// Match permission rules and execute the tool against the same normalized path.
pub fn image_file_path(input: &Value) -> Result<Option<String>> {
    let file_path = optional_string(input, "file_path", MAX_PATH_CHARS)?;
    let path = optional_string(input, "path", MAX_PATH_CHARS)?;
    if file_path.is_some() && path.is_some() && file_path != path {
        bail!("Provide only one image source per call. file_path and path refer to different files. Keep only file_path.");
    }
    Ok(file_path.or(path))
}

fn read_image_file(path: &Path) -> Result<Vec<u8>> {
    let metadata = std::fs::metadata(path).with_context(|| "Image file not found.")?;
    if !metadata.is_file() {
        bail!("The path is not a file.");
    }
    if metadata.len() > MAX_IMAGE_BYTES {
        bail!("The image exceeds the 10 MB limit.");
    }
    let bytes = std::fs::read(path).with_context(|| "Image file could not be read.")?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        bail!("The image exceeds the 10 MB limit.");
    }
    Ok(bytes)
}

fn view_library_image(services: &ToolServices, id: &str) -> Result<Value> {
    let mut entry = services
        .store
        .get_image(id)
        .context("failed to read the image library")?;
    if entry.is_none() {
        let mirror = services.store.data_dir().join("image-library");
        let _ = services.store.import_image_library_mirror(&mirror);
        entry = services
            .store
            .get_image(id)
            .context("failed to read the image library")?;
    }
    let Some(entry) = entry else {
        bail!("Image not found in the library.");
    };
    let file_name = Path::new(&entry.file)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| anyhow::anyhow!("The image library entry has an invalid file name."))?;
    let path = services
        .store
        .data_dir()
        .join("image-library")
        .join(file_name);
    let bytes = read_image_file(&path)?;
    let mime = sniff_image_mime(&bytes)
        .ok_or_else(|| anyhow::anyhow!("Only PNG, JPEG, GIF and WebP images are supported."))?;
    Ok(json!({
        "source": "image_library",
        "image_library_id": id,
        "name": file_name,
        "mime_type": mime,
        "bytes": bytes.len(),
        "image_url": data_url(mime, &bytes),
    }))
}

fn view_conversation_image(
    services: &ToolServices,
    requested: Option<&str>,
    message_id: i64,
    image_index: usize,
) -> Result<Value> {
    let (current, target) =
        crate::transcript_tools::resolve_conversation_target(services, requested)?;
    let conversation_id = target.as_str();
    let messages = match services
        .store
        .read_message_range(conversation_id, message_id, 0, 0)
    {
        Ok(messages) => messages,
        Err(error)
            if crate::transcript_tools::transcript_range_is_absent(
                &error,
                conversation_id,
                message_id,
            ) =>
        {
            bail!("Message {message_id} was not found in conversation {conversation_id}.");
        }
        Err(error) => {
            return Err(error).with_context(|| {
                format!("failed to read conversation {conversation_id} message {message_id}")
            })
        }
    };
    let message = messages
        .into_iter()
        .find(|message| message.id == message_id)
        .ok_or_else(|| {
            anyhow::anyhow!("Message {message_id} was not found in conversation {conversation_id}.")
        })?;
    if current != target {
        let view = services.store.cross_chat_view(
            Some(&current),
            conversation_id,
            &[(message_id, &message.content)],
        )?;
        anyhow::ensure!(
            view.visible.contains(&message_id),
            "Message {message_id} was not found in conversation {conversation_id}."
        );
    }
    let images = message
        .parts
        .iter()
        .filter_map(|part| match part {
            ChatContentPart::ImageUrl { image_url } => Some(image_url.url.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>();
    if images.is_empty() {
        bail!("This message has no image attachments.");
    }
    if image_index >= images.len() {
        bail!(
            "image_index {image_index} is out of range; this message has {} image(s).",
            images.len()
        );
    }
    let url = images[image_index];
    if url.len() > MAX_CONVERSATION_IMAGE_CHARS {
        bail!("The image attachment is too large to view.");
    }
    let (mime, bytes) = decode_data_url_image(url)?;
    services.check_history_result(Some(conversation_id))?;
    Ok(json!({
        "source": "conversation",
        "conversation_id": conversation_id,
        "message_id": message_id,
        "image_index": image_index,
        "image_count": images.len(),
        "mime_type": mime,
        "bytes": bytes.len(),
        "image_url": data_url(mime, &bytes),
    }))
}

fn accessible_image_path(services: &ToolServices, file_path: &str) -> Result<PathBuf> {
    let path = Path::new(file_path);
    if path.is_relative() {
        // Shell screenshots are commonly saved relative to the selected folder.
        // Never fall back to the process cwd, another root or the projects directory.
        let folder = services.folder_workspace.as_ref().context(
            "Use an absolute file_path, or provide project_id with a project-relative path.",
        )?;
        let resolved = folder
            .primary
            .join(path)
            .canonicalize()
            .context("Image file not found.")?;
        anyhow::ensure!(
            resolved.starts_with(&folder.primary),
            "The image file is outside the primary workspace."
        );
        return Ok(resolved);
    }
    let resolved = path
        .canonicalize()
        .with_context(|| "Image file not found.")?;
    if !resolved.is_file() {
        bail!("The path is not a file.");
    }
    let mut roots = Vec::new();
    if let Some(folder) = &services.folder_workspace {
        if let Ok(root) = folder.primary.canonicalize() {
            roots.push(root);
        }
        for additional in &folder.additional {
            if let Ok(root) = additional.canonicalize() {
                roots.push(root);
            }
        }
    }
    match services
        .allowed_project_ids
        .as_deref()
        .filter(|ids| !ids.is_empty())
    {
        Some(ids) => {
            for id in ids {
                if let Ok(root) = services.projects.project_root(id) {
                    if let Ok(root) = root.canonicalize() {
                        roots.push(root);
                    }
                }
            }
        }
        None => {
            if let Some(id) = services.target_project_id.as_deref() {
                if let Ok(root) = services.projects.project_root(id) {
                    if let Ok(root) = root.canonicalize() {
                        roots.push(root);
                    }
                }
            }
        }
    }
    if !roots.iter().any(|root| resolved.starts_with(root)) {
        bail!("The image file is outside this run's workspace or bound projects.");
    }
    Ok(resolved)
}

fn view_file_image(
    services: &ToolServices,
    file_path: &str,
    project_id: Option<&str>,
) -> Result<Value> {
    let resolved = if let Some(project_id) = project_id {
        crate::compat_tools::ensure_project_allowed(services, project_id)?;
        services
            .projects
            .project_path(project_id, file_path)
            .with_context(|| format!("failed to resolve project {project_id} path"))?
    } else {
        accessible_image_path(services, file_path)?
    };
    let bytes = read_image_file(&resolved)?;
    let mime = sniff_image_mime(&bytes)
        .ok_or_else(|| anyhow::anyhow!("Only PNG, JPEG, GIF and WebP images are supported."))?;
    let name = resolved
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("image")
        .to_string();
    Ok(json!({
        "source": if project_id.is_some() { "project" } else { "file" },
        "name": name,
        "file_path": resolved.display().to_string(),
        "mime_type": mime,
        "bytes": bytes.len(),
        "image_url": data_url(mime, &bytes),
    }))
}

pub struct ViewImageTool;

#[async_trait]
impl Tool for ViewImageTool {
    fn name(&self) -> &str {
        "view_image"
    }

    fn description(&self) -> &str {
        "View one image (PNG, JPEG, GIF or WebP, up to 10 MB). For a saved screenshot send only file_path, e.g. {\"file_path\":\"screenshots/home.png\"}. Add project_id only for a managed project-relative path. For an attachment use message_id (+ optional image_index), adding conversation_id for another chat. For a library image use only image_library_id. Omit unrelated fields or set them to null. Use separate calls for multiple images."
    }

    fn input_schema(&self) -> Value {
        // Some providers require every property on the wire. Each source's
        // fields must be nullable so the model can leave the others unused.
        json!({
            "type": "object",
            "properties": {
                "image_library_id": {
                    "type": ["string", "null"],
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Image library item id only. Null for files and chat attachments."
                },
                "conversation_id": {
                    "type": ["string", "null"],
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "For another chat's attachment use its exact conversationId from search_conversations. Omit or set to null for this chat."
                },
                "message_id": {
                    "type": ["integer", "null"],
                    "minimum": 1,
                    "description": "Transcript message id containing the image attachment."
                },
                "image_index": {
                    "type": ["integer", "null"],
                    "minimum": 0,
                    "maximum": 10000,
                    "description": "Zero-based attachment index, default 0. Null for files and library items."
                },
                "file_path": {
                    "type": ["string", "null"],
                    "minLength": 1,
                    "maxLength": 4096,
                    "description": "Path in a selected workspace (absolute or relative to the primary folder), or a managed project-relative path with project_id."
                },
                "path": {
                    "type": ["string", "null"],
                    "minLength": 1,
                    "maxLength": 4096,
                    "description": "Alias for file_path. Leave null when using file_path."
                },
                "project_id": {
                    "type": ["string", "null"],
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Managed project id bound to this run when file_path is project-relative."
                }
            },
            "additionalProperties": false
        })
    }

    fn electron_native(&self) -> bool {
        true
    }

    fn visibility(&self) -> ToolVisibility {
        ToolVisibility::AlwaysOn
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let object = input
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("view_image input must be an object"))?;
        for key in object.keys() {
            anyhow::ensure!(
                matches!(
                    key.as_str(),
                    "image_library_id"
                        | "conversation_id"
                        | "message_id"
                        | "image_index"
                        | "file_path"
                        | "path"
                        | "project_id"
                ),
                "unknown view_image parameter: {key}"
            );
        }
        let library_id = optional_string(&input, "image_library_id", MAX_ID_CHARS)?;
        let conversation_id = optional_string(&input, "conversation_id", MAX_ID_CHARS)?;
        let message_id = match input.get("message_id") {
            None | Some(Value::Null) => None,
            Some(value) => {
                let value = value
                    .as_i64()
                    .ok_or_else(|| anyhow::anyhow!("message_id must be a positive integer"))?;
                if value == 0 && conversation_id.is_none() {
                    // Legacy clients sometimes fill unused numeric arguments with zero.
                    None
                } else if value <= 0 {
                    bail!("message_id must be a positive integer");
                } else {
                    Some(value)
                }
            }
        };
        let image_index = match input.get("image_index") {
            None | Some(Value::Null) => 0usize,
            Some(value) => {
                let value = value
                    .as_i64()
                    .ok_or_else(|| anyhow::anyhow!("image_index must be a non-negative integer"))?;
                if value < 0 || value > 10_000 {
                    bail!("image_index is out of range");
                }
                value as usize
            }
        };
        let file_path = image_file_path(&input)?;
        let project_id = optional_string(&input, "project_id", MAX_ID_CHARS)?;

        if project_id.is_some() && file_path.is_none() {
            bail!("project_id requires file_path");
        }
        if message_id.is_none() && (conversation_id.is_some() || image_index != 0) {
            bail!("conversation_id and image_index require message_id");
        }

        let source_count = usize::from(library_id.is_some())
            + usize::from(file_path.is_some())
            + usize::from(message_id.is_some());
        if source_count == 0 {
            bail!("Provide image_library_id, message_id for a chat attachment, or file_path.");
        }
        if source_count > 1 {
            bail!("Provide only one image source per call. For screenshots use file_path, for library items use image_library_id, for chat attachments use conversation_id + message_id. Set unrelated fields to null.");
        }

        if let Some(id) = library_id.as_deref() {
            return view_library_image(services, id);
        }
        if let Some(message_id) = message_id {
            return view_conversation_image(
                services,
                conversation_id.as_deref(),
                message_id,
                image_index,
            );
        }
        view_file_image(
            services,
            file_path.as_deref().expect("validated file_path"),
            project_id.as_deref(),
        )
    }
}
