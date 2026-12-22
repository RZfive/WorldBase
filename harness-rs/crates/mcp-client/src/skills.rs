//! Skills over MCP (SEP-2640). A catalog belongs to exactly one initialized
//! transport. Only metadata leaves this module until a caller requests a file.

use super::McpConnection;
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;

pub(super) const EXTENSION: &str = "io.modelcontextprotocol/skills";
const MAX_FILES: usize = 512;
const MAX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PAGES: usize = 100;
const MAX_SKILLS: usize = 4096;
const ENTRY_FILE: &str = "SKILL.md";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSkillSummary {
    pub id: String,
    pub uri: String,
    pub name: String,
    pub description: String,
    pub dynamic: bool,
    /// Binds a run to this server's specific manifest. Empty for dynamic skills.
    pub revision: String,
    pub files: Vec<McpSkillFileSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSkillFileSummary {
    pub relative_path: String,
    pub size: u64,
}

// Preserve the exact URI. The server ID can itself contain colons, slashes
// and Unicode, so use one canonical, delimiter-free encoding for it.
fn skill_id(server: &str, uri: &str) -> String {
    let mut id = String::from("mcp-skill:");
    for byte in server.bytes() {
        write!(&mut id, "{byte:02x}").unwrap();
    }
    id.push(':');
    id.push_str(uri);
    id
}

pub fn parse_skill_id(id: &str) -> Option<(String, String)> {
    let (hex, uri) = id.strip_prefix("mcp-skill:")?.split_once(':')?;
    if hex.is_empty() || hex.len() % 2 != 0 || !lower_hex(hex) {
        return None;
    }
    let bytes = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16))
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    let server = String::from_utf8(bytes).ok()?;
    skill_root(uri).ok()?;
    Some((server, uri.to_owned()))
}

fn lower_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

// Validate before joining paths. URL normalization can hide ../ and may
// lowercase the authority, which is a case-sensitive part of MCP identity.
fn check_path(path: &str) -> Result<()> {
    ensure!(!path.chars().any(char::is_whitespace), "invalid skill path");
    for part in path.split('/') {
        let decoded = percent_encoding::percent_decode_str(part).decode_utf8()?;
        ensure!(
            !matches!(decoded.as_ref(), "" | "." | "..")
                && !decoded.contains(['/', '\\', '?', '#', '%', ':'])
                && !decoded.chars().any(char::is_control),
            "invalid skill path"
        );
    }
    Ok(())
}

fn skill_root(uri: &str) -> Result<&str> {
    let root = uri
        .strip_suffix("/SKILL.md")
        .context("expected a SKILL.md URI")?;
    let (scheme, path) = root.split_once("://").context("invalid skill URI")?;
    ensure!(
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')),
        "invalid skill URI scheme"
    );
    // A domain-specific scheme may include an explicit port. Keep the
    // complete authority in the original URI; never resolve it as a URL.
    if let Some((authority, rest)) = path.split_once('/') {
        let host = match authority.rsplit_once(':') {
            Some((host, port)) if port.parse::<u16>().is_ok() => host,
            _ => authority,
        };
        check_path(host)?;
        check_path(rest)?;
    } else {
        check_path(path)?;
    }
    Ok(root)
}

#[derive(Deserialize, Serialize)]
struct PublishedFile {
    uri: String,
    digest: String,
    size: u64,
}

struct Skill {
    summary: McpSkillSummary,
    // The full manifest and YAML are deliberately private. Neither the
    // renderer nor a model may supply verification data with a read request.
    frontmatter: Value,
    files: BTreeMap<String, PublishedFile>,
    dynamic_bytes: AtomicU64,
}

impl Skill {
    fn parse(server: &str, value: &Value) -> Result<Self> {
        let uri = value["uri"].as_str().context("missing skill URI")?;
        let root = skill_root(uri)?;
        let frontmatter = &value["frontmatter"];
        let name = frontmatter["name"].as_str().context("missing skill name")?;
        let description = frontmatter["description"]
            .as_str()
            .context("missing skill description")?;
        ensure!(
            !name.is_empty()
                && name.chars().count() <= 64
                && !name.starts_with('-')
                && !name.ends_with('-')
                && !name.contains("--")
                && name
                    .chars()
                    .all(|c| c == '-' || (c.is_alphanumeric() && !c.is_uppercase()))
                && percent_encoding::percent_decode_str(root.rsplit('/').next().unwrap())
                    .decode_utf8()?
                    == name,
            "skill name does not match URI or is invalid"
        );
        ensure!(
            !description.trim().is_empty() && description.chars().count() <= 1024,
            "invalid skill description"
        );
        let dynamic = value["resources"] == "dynamic";
        let mut files = BTreeMap::new();
        if !dynamic {
            let manifest = value["resources"]
                .as_array()
                .context("missing skill manifest")?;
            ensure!(manifest.len() <= MAX_FILES, "skill exceeds 512 files");
            let mut remaining = MAX_BYTES;
            let prefix = format!("{root}/");
            for raw in manifest {
                let file: PublishedFile = serde_json::from_value(raw.clone())?;
                remaining = remaining
                    .checked_sub(file.size)
                    .context("skill exceeds 16 MiB")?;
                let path = file
                    .uri
                    .strip_prefix(&prefix)
                    .context("file outside skill root")?;
                check_path(path)?;
                ensure!(
                    file.digest
                        .strip_prefix("sha256:")
                        .is_some_and(|hex| hex.len() == 64 && lower_hex(hex)),
                    "invalid skill file digest"
                );
                ensure!(
                    files.insert(path.to_owned(), file).is_none(),
                    "duplicate skill file"
                );
            }
            ensure!(
                files.contains_key(ENTRY_FILE),
                "skill manifest missing SKILL.md"
            );
        }
        // BTreeMap gives a stable order across differently paged/sorted responses.
        let revision = if dynamic {
            String::new()
        } else {
            let mut metadata = frontmatter.clone();
            metadata.sort_all_objects();
            let canonical = serde_json::to_vec(&(metadata, &files))?;
            format!("sha256:{:x}", Sha256::digest(canonical))
        };
        let summary = McpSkillSummary {
            id: skill_id(server, uri),
            uri: uri.to_owned(),
            name: name.to_owned(),
            description: description.to_owned(),
            dynamic,
            revision,
            files: files
                .iter()
                .map(|(relative_path, file)| McpSkillFileSummary {
                    relative_path: relative_path.clone(),
                    size: file.size,
                })
                .collect(),
        };
        Ok(Self {
            summary,
            frontmatter: frontmatter.clone(),
            files,
            dynamic_bytes: AtomicU64::new(0),
        })
    }

    async fn read(&self, connection: &McpConnection, path: &str) -> Result<String> {
        check_path(path)?;
        let uri = if self.summary.dynamic {
            format!("{}/{path}", skill_root(&self.summary.uri)?)
        } else {
            self.files
                .get(path)
                .context("file is not in the skill manifest")?
                .uri
                .clone()
        };
        let result = connection.read_resource(&uri).await?;
        self.verify(&uri, path, result)
    }

    fn verify(&self, uri: &str, path: &str, mut result: Value) -> Result<String> {
        let contents = result
            .get_mut("contents")
            .and_then(Value::as_array_mut)
            .context("missing resource contents")?;
        ensure!(
            contents.len() == 1 && contents[0]["uri"] == uri,
            "unexpected skill resource URI or count"
        );
        let data = &mut contents[0];
        let bytes = match (data["text"].take(), data["blob"].take()) {
            (Value::String(text), Value::Null) => text.into_bytes(),
            (Value::Null, Value::String(blob)) => {
                ensure!(
                    blob.len() <= (MAX_BYTES as usize).div_ceil(3) * 4,
                    "skill exceeds 16 MiB"
                );
                STANDARD.decode(blob).context("invalid skill file base64")?
            }
            _ => bail!("expected one text or blob skill resource"),
        };
        let size = bytes.len() as u64;
        if self.summary.dynamic {
            self.dynamic_bytes
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                    used.checked_add(size).filter(|n| *n <= MAX_BYTES)
                })
                .map_err(|_| anyhow::anyhow!("dynamic skill exceeds 16 MiB"))?;
        } else {
            let file = self
                .files
                .get(path)
                .context("file is not in the skill manifest")?;
            ensure!(
                size == file.size,
                "skill file size mismatch, refresh the skill"
            );
            ensure!(
                format!("sha256:{:x}", Sha256::digest(&bytes)) == file.digest,
                "skill file digest mismatch, refresh the skill"
            );
        }
        let text = String::from_utf8(bytes).context("skill file is not UTF-8 text")?;
        if path == ENTRY_FILE {
            ensure!(
                parse_frontmatter(&text)? == self.frontmatter,
                "skill frontmatter mismatch, refresh the skill"
            );
        }
        Ok(text)
    }
}

fn parse_frontmatter(text: &str) -> Result<Value> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let (first, rest) = text.split_once('\n').context("missing skill frontmatter")?;
    ensure!(first.trim_end() == "---", "missing skill frontmatter");
    let mut end = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end() == "---" {
            let fields: serde_yaml::Value = serde_yaml::from_str(&rest[..end])
                .map_err(|_| anyhow::anyhow!("invalid skill frontmatter"))?;
            return Ok(serde_json::to_value(fields)?);
        }
        end += line.len();
    }
    bail!("unterminated skill frontmatter")
}

#[derive(Default)]
struct Listing {
    entries: BTreeMap<String, Arc<Skill>>,
    error: Option<String>,
}

impl Listing {
    async fn fetch(connection: &McpConnection) -> Result<Self> {
        let mut listing = Self::default();
        let mut cursors = BTreeSet::new();
        let mut params = json!({});
        for _ in 0..MAX_PAGES {
            let result = connection.request("skills/list", params).await?;
            let skills = result["skills"]
                .as_array()
                .context("invalid skills/list result")?;
            ensure!(
                skills.len() + listing.entries.len() <= MAX_SKILLS,
                "too many MCP skills"
            );
            for value in skills {
                match Skill::parse(connection.name(), value) {
                    Ok(skill) => {
                        ensure!(
                            listing
                                .entries
                                .insert(skill.summary.uri.clone(), Arc::new(skill))
                                .is_none(),
                            "duplicate skill URI"
                        );
                    }
                    Err(error) => {
                        // One invalid manifest must not hide unrelated skills.
                        listing
                            .error
                            .get_or_insert_with(|| format!("Invalid MCP skill: {error}"));
                    }
                }
            }
            let cursor = match &result["nextCursor"] {
                Value::Null => return Ok(listing),
                Value::String(cursor) => cursor.clone(),
                _ => bail!("invalid skills/list cursor"),
            };
            ensure!(
                cursors.insert(cursor.clone()),
                "repeated skills/list cursor"
            );
            params = json!({"cursor":cursor});
        }
        bail!("too many skills/list pages")
    }
}

#[derive(Default)]
pub(super) struct SkillCatalog {
    // Serialize updates, but allow status/UI to use the last complete listing
    // without blocking behind a slow network operation.
    updating: Mutex<()>,
    listing: Mutex<Listing>,
}

impl SkillCatalog {
    pub async fn discover(connection: &McpConnection, init: &Value) -> Option<Self> {
        let capabilities = &init["capabilities"];
        if !capabilities["resources"].is_object()
            || !capabilities["extensions"][EXTENSION].is_object()
        {
            return None;
        }
        let catalog = Self::default();
        catalog.refresh(connection).await;
        Some(catalog)
    }

    pub async fn refresh(&self, connection: &McpConnection) {
        let _update = self.updating.lock().await;
        let listing = Listing::fetch(connection)
            .await
            .unwrap_or_else(|error| Listing {
                error: Some(format!("skills/list: {error}")),
                ..Listing::default()
            });
        *self.listing.lock().await = listing;
    }

    pub async fn snapshot(&self) -> (Vec<McpSkillSummary>, Option<String>) {
        let listing = self.listing.lock().await;
        (
            listing
                .entries
                .values()
                .map(|entry| entry.summary.clone())
                .collect(),
            listing.error.clone(),
        )
    }

    pub async fn get(&self, connection: &McpConnection, uri: &str) -> Result<McpSkillSummary> {
        skill_root(uri)?;
        let _update = self.updating.lock().await;
        let result = connection.request("skills/get", json!({"uri":uri})).await?;
        let skill = Skill::parse(connection.name(), &result["skill"])?;
        ensure!(
            skill.summary.uri == uri,
            "skills/get returned a different URI"
        );
        let summary = skill.summary.clone();
        let mut listing = self.listing.lock().await;
        ensure!(
            listing.entries.len() < MAX_SKILLS || listing.entries.contains_key(uri),
            "too many MCP skills"
        );
        listing.entries.insert(uri.to_owned(), Arc::new(skill));
        Ok(summary)
    }

    pub async fn read(
        &self,
        connection: &McpConnection,
        uri: &str,
        path: &str,
        revision: Option<&str>,
    ) -> Result<String> {
        let entry = self
            .listing
            .lock()
            .await
            .entries
            .get(uri)
            .cloned()
            .context("skill not found in the current MCP catalog")?;
        if let Some(expected) = revision {
            ensure!(
                entry.summary.revision == expected,
                "MCP skill changed, review the new version"
            );
        }
        let text = entry.read(connection, path).await?;
        ensure!(
            self.listing
                .lock()
                .await
                .entries
                .get(uri)
                .is_some_and(|now| Arc::ptr_eq(now, &entry)),
            "MCP skill changed during read"
        );
        Ok(text)
    }
}

#[cfg(test)]
mod tests;
