//! Reconcile a verified save with same-turn source evidence. This includes
//! independent siblings in a batch. Check the permission and current bytes
//! before adding a transient hint. Retain only a rule and a fingerprint.
use super::*;
use crate::agent::table_calc::grouped::review as grouped;
use crate::agent::{output_review, table_calc::rates::Unit, PendingSave};
use std::path::PathBuf;

#[derive(Default, Clone, Copy)]
pub(in super::super) struct Rules {
    rates: Option<Unit>,
    column_sums: bool,
    missing_as_zero: bool,
    grammar: Option<[u8; 32]>,
    ambiguous: bool,
}

pub(in super::super) struct Pending {
    rules: Rules,
    ids: Vec<String>,
}

impl Rules {
    pub(in super::super) fn requested(text: &str) -> Self {
        let column_sums = grouped::requested(text);
        Self {
            rates: Unit::requested(text),
            column_sums,
            missing_as_zero: column_sums && grouped::missing_as_zero(text),
            ..Self::default()
        }
    }

    // Called for a matched, successful native read. A runtime retry may add
    // an intervening user-role message. Only reuse this exact source in the
    // same request. Real user steering constructs a fresh SaveReview.
    pub(in super::super) fn read(&mut self, services: &ToolServices, name: &str, receipt: &str) {
        if self.ambiguous
            || receipt.len() > 24_576
            || !matches!(extension(name).as_str(), "md" | "txt" | "rst")
        {
            return;
        }
        let Some(source) = read_text(name, receipt) else {
            return;
        };
        if output_review::signed_lines(&source).is_none() {
            return;
        }
        if let Some(proof) = identity(services, name, &source) {
            if self.grammar.is_some_and(|last| last != proof) {
                self.ambiguous = true;
                self.grammar = None;
            } else {
                self.grammar = Some(proof);
            }
        }
    }

    pub(in super::super) fn pending(&self, save: Option<&PendingSave>) -> Option<Pending> {
        let save = save?;
        if (self.grammar.is_none() && self.rates.is_none() && !self.column_sums)
            || !save.companions.is_empty()
            || !(1..=8).contains(&save.ids.len())
        {
            return None;
        }
        Some(Pending {
            rules: *self,
            ids: save.ids.clone(),
        })
    }
}

fn extension(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

impl Pending {
    pub(in super::super) async fn review(
        self,
        hub: &Hub,
        services: &ToolServices,
        tools: &[Arc<dyn Tool>],
        stream_id: &str,
        abort: &CancellationToken,
        messages: &mut [LlmMessage],
    ) -> Option<Vec<(PathBuf, [u8; 32])>> {
        let root = services
            .folder_workspace
            .as_ref()
            .filter(|w| w.additional.is_empty())?
            .primary
            .as_path();
        let reader = tools
            .iter()
            .find(|t| t.name() == READ && t.electron_native())?;
        let sources = gather(messages, ReadScope::All, &hub.read_origins, services);
        let last = messages.last_mut()?;
        let mut pending: HashSet<_> = self.ids.iter().collect();
        if last.role != LlmRole::User
            || self.ids.len() != last.content.len()
            || !last.content.iter().all(|block| {
                matches!(block, ContentBlock::ToolResult { tool_use_id, is_error: false, .. }
                    if pending.remove(tool_use_id))
            })
        {
            return None;
        }
        let mut paths = HashSet::new();
        let mut notes = vec![];
        let mut disputes = vec![];
        let mut verify = HashSet::new();
        let mut outputs = vec![];
        let mut bytes = 128 * 1024usize;
        for (i, block) in last.content.iter().enumerate() {
            let ContentBlock::ToolResult { content, .. } = block else {
                return None;
            };
            bytes = bytes.checked_sub(content.len())?;
            let mut receipt: Value = serde_json::from_str(content).ok()?;
            let path = receipt["file_path"].as_str()?;
            if path.len() > 192 || !paths.insert(root.join(path)) {
                return None;
            }
            if receipt["success"] != true
                || receipt["verified"] != true
                || receipt["content_truncated"] == true
                || receipt.get("output_review").is_some()
            {
                continue;
            }
            let Some(saved) = receipt["after_content"]
                .as_str()
                .filter(|s| s.len() <= 32_768)
            else {
                continue;
            };
            let hint = match extension(path).as_str() {
                "json" if self.rules.rates.is_some() => {
                    let tables: Vec<_> = sources
                        .iter()
                        .enumerate()
                        .filter(|(_, s)| !s.prior_turn && table(&s.path))
                        .collect();
                    let input = tables
                        .iter()
                        .map(|(_, s)| (s.path.as_str(), s.numbered.as_str()))
                        .collect::<Vec<_>>();
                    let Some(diff) = serde_json::from_str(saved)
                        .ok()
                        .and_then(|v| self.rules.rates?.discrepancy(&input, &v))
                    else {
                        continue;
                    };
                    verify.extend(tables.iter().map(|(idx, _)| *idx));
                    disputes.push((PathBuf::from(path), Sha256::digest(saved.as_bytes()).into()));
                    json!({"rate_comparison":diff,"check":"One rounded value differs from the rate formula matching the other rows. Positions are one-based. Recalculate amount × rate / scale with the requested rounding, then check every dependent value and total. Preserve intentional exceptions."})
                }
                "json" if self.rules.column_sums => {
                    let inputs: Vec<_> = sources
                        .iter()
                        .enumerate()
                        .filter(|(_, s)| !s.prior_turn && extension(&s.path) == "json")
                        .collect();
                    let data = inputs
                        .iter()
                        .map(|(_, s)| s.original.as_str())
                        .collect::<Vec<_>>();
                    let Some(diff) = grouped::differences(&data, saved, self.rules.missing_as_zero)
                    else {
                        continue;
                    };
                    verify.extend(inputs.iter().map(|(idx, _)| *idx));
                    disputes.push((PathBuf::from(path), Sha256::digest(saved.as_bytes()).into()));
                    let check = if diff.get("empty_sums").is_some() {
                        "Review the listed saved cells. In empty_sums the key occurs repeatedly and every source value in that column is missing. With missing values counted as zero the sum is numeric 0. Preserve separately copied rows. Locations are one-based including the key column. Check any other differences too. Keep intentional exceptions."
                    } else {
                        "Compare these saved cells with sums by exact first-column key. Locations are one-based, including the key column. All compatible inputs agree on the listed sums. Decimal sums shown as exact strings. Check the intended source, scope, missing values and output type. Correct errors and keep intentional exceptions."
                    };
                    json!({"column_comparison":diff,"check":check})
                }
                "py" | "js" | "mjs" | "ts" | "tsx" if self.rules.grammar.is_some() => {
                    let Some((idx, source)) = sources.iter().enumerate().find(|(_, s)| {
                        identity(services, &s.path, &s.original) == self.rules.grammar
                    }) else {
                        continue;
                    };
                    let Some(note) = output_review::signed_lines(&source.original)
                        .and_then(|lines| output_review::probe(path, saved, lines))
                    else {
                        continue;
                    };
                    verify.insert(idx);
                    Value::String(note)
                }
                _ => continue,
            };
            let relative = root.join(path);
            let relative = relative.strip_prefix(root).ok()?;
            if relative
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
            {
                return None;
            }
            outputs.push(Source {
                path: relative.to_str()?.to_owned(),
                numbered: String::new(),
                original: saved.to_owned(),
                latest_batch: true,
                prior_turn: false,
            });
            if receipt["next_step"] == crate::agent::verified_finish::NEXT_STEP {
                receipt.as_object_mut()?.remove("next_step");
            }
            receipt["output_review"] = hint;
            let text = receipt.to_string();
            if text.chars().count() > TOOL_RESULT_INLINE_THRESHOLD_CHARS {
                return None;
            }
            notes.push((i, text));
        }
        if notes.is_empty() || verify.is_empty() {
            return None;
        }
        let fresh = async {
            for source in verify.into_iter().map(|i| &sources[i]).chain(&outputs) {
                if matches_disk(hub, reader, root, stream_id, abort, source).await != Some(true) {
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
        for (index, text) in notes {
            if let ContentBlock::ToolResult { content, .. } = &mut last.content[index] {
                *content = text;
            }
        }
        Some(disputes)
    }
}
