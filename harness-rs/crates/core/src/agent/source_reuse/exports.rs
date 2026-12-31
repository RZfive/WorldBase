//! Two consecutive verified JSON exports from one closed request. Keep
//! only native receipt fingerprints between steps. Recheck both snapshots
//! and the original table with the ordinary read permissions before use.
use super::*;
use crate::agent::{table_calc::partitions::Schema, PendingSave};
use std::path::PathBuf;

pub(in super::super) struct Exports {
    paths: [PathBuf; 2],
    schema: Schema,
    receipts: [Option<[u8; 32]>; 2],
}

pub(in super::super) struct Check {
    outputs: [Source; 2],
    schema: Schema,
}

impl Exports {
    pub(in super::super) fn requested(prompt: &str, paths: Vec<PathBuf>) -> Option<Self> {
        let paths: [PathBuf; 2] = paths.try_into().ok()?;
        if !paths.iter().all(|p| {
            p.extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("json"))
        }) {
            return None;
        }
        Some(Self {
            paths,
            schema: Schema::requested(prompt)?,
            receipts: [None; 2],
        })
    }

    pub(in super::super) fn capture(
        &mut self,
        messages: &[LlmMessage],
        save: Option<&PendingSave>,
        services: &ToolServices,
    ) -> Option<Check> {
        let mut proofs = std::mem::take(&mut self.receipts);
        let save = save.filter(|s| s.companions.is_empty() && (1..=2).contains(&s.ids.len()))?;
        let last = messages.last()?;
        if last.role != LlmRole::User || last.content.len() != save.ids.len() {
            return None;
        }
        let mut seen: HashSet<_> = save.ids.iter().collect();
        let mut outputs = [None, None];
        let root = services.folder_workspace_root();
        for (offset, receipt) in messages.iter().rev().step_by(2).take(2).enumerate() {
            if receipt.role != LlmRole::User || receipt.content.len() > 2 {
                break;
            }
            for item in &receipt.content {
                let ContentBlock::ToolResult {
                    tool_use_id,
                    content,
                    is_error: false,
                } = item
                else {
                    return None;
                };
                if content.len() > 50_000 {
                    return None;
                }
                let proof = identity(services, tool_use_id, content)?;
                if offset == 0 {
                    if !seen.remove(tool_use_id) {
                        return None;
                    }
                } else if !proofs.contains(&Some(proof)) {
                    continue;
                }
                let data: Value = serde_json::from_str(content).ok()?;
                if data["success"] != true
                    || data["verified"] != true
                    || data["content_truncated"] == true
                {
                    return None;
                }
                let path = data["file_path"].as_str()?.trim_start_matches("./");
                let i = self.paths.iter().position(|p| *p == root.join(path))?;
                if outputs[i].is_some() || (offset != 0 && proofs[i] != Some(proof)) {
                    return None;
                }
                outputs[i] = Some(Source {
                    request_path: path.into(),
                    path: self.paths[i].strip_prefix(root).ok()?.to_str()?.to_owned(),
                    original: data["after_content"].as_str()?.to_owned(),
                    numbered: String::new(),
                    latest_batch: offset == 0,
                    prior_turn: false,
                });
                proofs[i] = Some(proof);
            }
            if proofs.iter().any(Option::is_none) || outputs.iter().all(Option::is_some) {
                break;
            }
        }
        if !seen.is_empty() {
            return None;
        }
        self.receipts = proofs;
        let [a, b] = outputs;
        Some(Check {
            outputs: [a?, b?],
            schema: self.schema.clone(),
        })
    }
}

impl Check {
    /// Only remember the two disputed fingerprints. Neither a match
    /// nor an unavailable check can certify delivery.
    pub(in super::super) async fn review(
        self,
        hub: &Hub,
        services: &ToolServices,
        tools: &[Arc<dyn Tool>],
        stream_id: &str,
        abort: &CancellationToken,
        messages: &mut [LlmMessage],
    ) -> Option<[(PathBuf, [u8; 32]); 2]> {
        let sources = gather(messages, ReadScope::Tables, &hub.read_origins, services);
        let current: Vec<_> = sources.iter().filter(|s| !s.prior_turn).collect();
        let tables = current
            .iter()
            .map(|s| (s.path.as_str(), s.numbered.as_str()))
            .collect::<Vec<_>>();
        let diff = self.schema.compare(
            &tables,
            self.outputs.each_ref().map(|s| s.original.as_str()),
        )?;
        if diff.is_null() {
            return None;
        }
        let root = services
            .folder_workspace
            .as_ref()
            .filter(|w| w.additional.is_empty())?
            .primary
            .as_path();
        let reader = tools
            .iter()
            .find(|t| t.name() == READ && t.electron_native())?;
        let fresh = async {
            for src in current.into_iter().chain(&self.outputs) {
                if matches_disk(hub, reader, root, stream_id, abort, src).await != Some(true) {
                    return None;
                }
            }
            Some(())
        };
        tokio::select! {
            biased;
            _ = abort.cancelled() => return None,
            result = tokio::time::timeout(Duration::from_millis(250), fresh) => result.ok()??,
        }
        let ContentBlock::ToolResult {
            content,
            is_error: false,
            ..
        } = messages.last_mut()?.content.last_mut()?
        else {
            return None;
        };
        let mut receipt: Value = serde_json::from_str(content).ok()?;
        if receipt.get("output_review").is_some() {
            return None;
        }
        receipt["output_review"] = json!({"partition_comparison":diff});
        receipt["next_step"] = json!("Grouped counts disagree with input rows after removing the IDs in the other file. Check the saved exclusions, filters, counts and dependent totals together. Correct accidental differences. Explain intentional exceptions.");
        let encoded = receipt.to_string();
        if encoded.chars().count() > TOOL_RESULT_INLINE_THRESHOLD_CHARS {
            return None;
        }
        *content = encoded;
        Some(self.outputs.map(|s| {
            (
                PathBuf::from(s.path),
                Sha256::digest(s.original.as_bytes()).into(),
            )
        }))
    }
}
