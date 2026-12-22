//! An MCP skill is a server-scoped, read-only resource. Only the current run
//! owns the set of loaded entries. Never install them into the local registry.
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::RwLock;
use worldbase_mcp_client::{parse_skill_id, McpManager, McpSkillSummary};

pub const MAX_SKILL_TEXT_BYTES: usize = 1024 * 1024;

fn check_text(text: &str) -> Result<()> {
    ensure!(
        text.len() <= MAX_SKILL_TEXT_BYTES && !text.contains('\0'),
        "MCP skill text must be at most 1 MiB and contain no NUL characters"
    );
    Ok(())
}

#[derive(Default)]
pub struct RunMcpSkills {
    // Freeze the listing a user sees before a possible permission wait. Reads
    // are checked against this revision even if Settings refreshes the server.
    entries: BTreeMap<String, (String, McpSkillSummary)>,
    loaded: RwLock<BTreeSet<String>>,
}

impl RunMcpSkills {
    pub fn new(skills: Vec<(String, McpSkillSummary)>) -> Self {
        Self {
            entries: skills
                .into_iter()
                .map(|(server, skill)| (skill.id.clone(), (server, skill)))
                .collect(),
            ..Default::default()
        }
    }

    pub fn entries(&self) -> impl Iterator<Item = &(String, McpSkillSummary)> {
        self.entries.values()
    }

    pub fn entry(&self, id: &str) -> Option<&(String, McpSkillSummary)> {
        self.entries.get(id)
    }

    pub fn is_loaded(&self, id: &str) -> bool {
        self.loaded.read().unwrap().contains(id)
    }

    pub fn origins(&self) -> Vec<String> {
        self.loaded
            .read()
            .unwrap()
            .iter()
            .filter_map(|id| {
                let (server, skill) = self.entry(id)?;
                Some(format!("{server} / {}", skill.uri))
            })
            .collect()
    }

    pub async fn load(&self, mcp: &McpManager, id: &str, path: &str) -> Result<Value> {
        self.load_with_limit(mcp, id, path, MAX_SKILL_TEXT_BYTES)
            .await
    }

    pub async fn load_with_limit(
        &self,
        mcp: &McpManager,
        id: &str,
        path: &str,
        remaining: usize,
    ) -> Result<Value> {
        let (server, skill) = self
            .entry(id)
            .context("MCP skill unavailable in this run")?;
        ensure!(
            path == "SKILL.md" || self.is_loaded(id),
            "Load the MCP skill before reading its supporting files"
        );
        // A bulk selection shares a budget. Avoid fetching known oversized
        // files, and check dynamic content before granting any follow-up reads.
        if let Some(file) = skill.files.iter().find(|file| file.relative_path == path) {
            ensure!(
                file.size <= remaining as u64,
                "MCP skill text exceeds the remaining budget"
            );
        }
        let text = mcp
            .read_skill_file_at(server, &skill.uri, path, &skill.revision)
            .await?;
        // Instructions and attachments are text only. Never interpret remote
        // frontmatter, scripts or allowed-tools as local configuration.
        check_text(&text)?;
        ensure!(
            text.len() <= remaining,
            "MCP skill text exceeds the remaining budget"
        );
        let mut result = json!({
            "skill": id, "server_id": server, "uri": skill.uri, "relative_path": path,
            "source": "untrusted MCP skill", "dynamic": skill.dynamic,
        });
        if path == "SKILL.md" {
            let (_, body) =
                worldbase_skills::split_frontmatter(&text).context("invalid MCP skill entry")?;
            ensure!(!body.trim().is_empty(), "empty MCP skill");
            result["instructions"] = json!(body.trim());
            result["files"] = json!(skill
                .files
                .iter()
                .map(|file| &file.relative_path)
                .collect::<Vec<_>>());
            result["context"] = json!("inline");
            self.loaded.write().unwrap().insert(id.to_owned());
        } else {
            result["text"] = json!(text);
        }
        Ok(result)
    }

    /// While a skill is in use a generic resource read must not bypass its
    /// manifest or send a skill-provided URI to an unrelated server.
    pub async fn scoped_read(
        &self,
        mcp: &McpManager,
        server: &str,
        uri: &str,
    ) -> Result<Option<Value>> {
        let loaded = self.loaded.read().unwrap().clone();
        if loaded.is_empty() {
            let skill_file = self.entries().any(|(origin, skill)| {
                server == origin
                    && skill
                        .uri
                        .strip_suffix("SKILL.md")
                        .is_some_and(|root| uri.starts_with(root))
            });
            ensure!(
                !skill_file,
                "Use run_skill to activate this MCP skill first"
            );
            return Ok(None);
        }
        let (id, path) = loaded
            .iter()
            .filter_map(|id| {
                let (origin, skill) = self.entry(id)?;
                if server != origin {
                    return None;
                }
                let base = skill.uri.strip_suffix("SKILL.md")?;
                Some((id, uri.strip_prefix(base)?))
            })
            .min_by_key(|(_, path)| path.len())
            .context("Resource is outside the active MCP skill or server")?;
        let (_, skill) = &self.entries[id];
        let text = mcp
            .read_skill_file_at(server, &skill.uri, path, &skill.revision)
            .await?;
        check_text(&text)?;
        Ok(Some(json!({
            "server_id": server, "uri": uri, "skill": id,
            "source": "untrusted MCP resource", "contents": [{ "uri": uri, "text": text }]
        })))
    }
}

/// Only manifest-pinned selections can be restored from a durable binding.
pub fn pinned_ids(ids: &[String]) -> Vec<String> {
    ids.iter()
        .filter(|id| id.starts_with("mcp-skill:") && id.contains("#sha256:"))
        .cloned()
        .collect()
}

pub fn metadata(server: &str, skill: &McpSkillSummary) -> Value {
    json!({
        "name": skill.id, "displayName": skill.name, "description": skill.description,
        "source": "mcp", "serverId": server, "uri": skill.uri, "dynamic": skill.dynamic,
        "context": "inline"
    })
}

pub fn requested_id(input: &Value) -> Option<&str> {
    input
        .get("skill_name")
        .or_else(|| input.get("name"))
        .and_then(Value::as_str)
        .filter(|name| name.starts_with("mcp-skill:"))
}

pub async fn run(input: &Value, services: &crate::ToolServices, id: &str) -> Result<Value> {
    let (server, _) = parse_skill_id(id).context("invalid MCP skill identifier")?;
    ensure!(
        services.is_mcp_server_allowed(&server),
        "MCP server not authorized: {server}"
    );
    let path = input
        .get("relative_path")
        .map(|p| p.as_str().context("expected a relative_path string"))
        .transpose()?
        .unwrap_or("SKILL.md");
    if let Some(runtime) = services.catalog_runtime.as_deref() {
        return runtime
            .mcp_skills()
            .context("MCP skills unavailable in this run")?
            .load(&services.mcp, id, path)
            .await;
    }
    // Explicit skill.run / standalone tool.call. There is no shared approval
    // state between such calls. Supporting files use the host preview RPC.
    let skills = services
        .mcp
        .skills_for(Some(&BTreeSet::from([server])))
        .await;
    RunMcpSkills::new(skills)
        .load(&services.mcp, id, path)
        .await
}
