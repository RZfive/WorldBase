//! Run-local recovery. Only real calls and observations belong in the transcript.
use super::{
    tool_iteration_fingerprint, ContentBlock, LlmMessage, LlmRole, LlmTool, PromptToolContext,
    RunToolExecution, FINISH_TASK_TOOL_NAME,
};
use crate::privacy::PlaceholderError;
use serde_json::Value;

// Bound discarded proposals, never the number of different approaches.
const MAX_REDIRECTS: usize = 4;

#[derive(Default)]
pub(super) struct ToolRecovery {
    last: Option<u64>,
    identical: usize,
    stalled: Vec<(String, Value)>,
    redirects: usize,
    advice: Option<Advice>,
}

enum Advice {
    File { image: bool, project: bool },
    MaskedOutput,
    Address,
    Access,
    UnknownTool,
    DraftTarget,
    DraftConflict,
    SheetOperation,
    Failure,
    Reuse,
}

// Keep untrusted tool output in its original result block. Only a fixed
// category and names from the currently visible catalog go into the nudge.
fn failure_advice(input: &Value, result: &RunToolExecution) -> Option<Advice> {
    let error = result.content.as_str();
    let name = result.name.as_str();
    if !result.is_error {
        // A batched fetch reports failures per page, not at the top level.
        if name == "fetch_webpage"
            && serde_json::from_str::<Value>(error)
                .is_ok_and(|v| v["failure_count"].as_u64().is_some_and(|n| n > 0))
        {
            return Some(Advice::Address);
        }
        return None;
    }
    if error.starts_with("unknown tool:") {
        return Some(Advice::UnknownTool);
    }
    if [
        "权限被拒绝",
        "未获授权",
        "did not authorize",
        "outside the",
        "outside this",
        "Permission denied",
        "Blocked target host",
    ]
    .iter()
    .any(|marker| error.contains(marker))
    {
        return Some(Advice::Access);
    }
    if name == "doc_draft" {
        if error.starts_with("draftConflict:") || error.starts_with("draftSourceChanged:") {
            return Some(Advice::DraftConflict);
        }
        if error.starts_with("invalid document artifact id")
            || error.starts_with("文档不存在:")
            || error.starts_with("doc_draft 需要 artifact_id")
        {
            return Some(Advice::DraftTarget);
        }
        if input["kind"] == "xlsx" && error.starts_with("ops[") {
            return Some(Advice::SheetOperation);
        }
    }
    if matches!(name, "web_fetch" | "fetch_webpage") || input["url"].is_string() {
        return Some(Advice::Address);
    }
    let image = name == "view_image";
    let path_input = ["file_path", "path", "dir_path", "root_path", "cwd"]
        .iter()
        .any(|&key| input[key].is_string());
    if image
        || (path_input
            && [
                "No such file",
                "ENOENT",
                "file not found",
                "path not found",
                "does not exist",
                "not a file",
                "not a directory",
                "cannot find the path",
                "cannot find the file",
                "不存在",
                "找不到",
            ]
            .iter()
            .any(|marker| error.contains(marker)))
    {
        return Some(Advice::File {
            image,
            project: input["project_id"].is_string(),
        });
    }
    None
}

impl ToolRecovery {
    pub(super) fn observe(
        &mut self,
        calls: &[(String, String, Value)],
        results: &[RunToolExecution],
    ) {
        let current = tool_iteration_fingerprint(calls, results);
        self.identical = if current.is_some() && current == self.last {
            self.identical + 1
        } else {
            usize::from(current.is_some())
        };
        self.last = current;
        self.redirects = 0;
        self.stalled.clear();
        self.advice = calls
            .iter()
            .zip(results)
            .find_map(|((_, _, input), result)| failure_advice(input, result));

        // Allow a transient failure to clear. Successful reads can legitimately
        // be repeated for confirmation. Live polls have no fingerprint.
        let failed = self.advice.is_some() || results.iter().any(|r| r.is_error);
        let threshold = if failed { 2 } else { 3 };
        if self.identical >= threshold {
            self.stalled = calls
                .iter()
                .map(|(_, n, a)| (n.clone(), a.clone()))
                .collect();
            self.advice.get_or_insert(if failed {
                Advice::Failure
            } else {
                Advice::Reuse
            });
        }
    }

    // Compare the complete ordered batch, excluding provider IDs and the
    // virtual completion marker. New arguments or a new sibling get to run.
    pub(super) fn repeats(&self, message: &LlmMessage) -> bool {
        !self.stalled.is_empty()
            && message
                .content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::ToolUse { name, input, .. } if name != FINISH_TASK_TOOL_NAME => {
                        Some((name, input))
                    }
                    _ => None,
                })
                .eq(self.stalled.iter().map(|(name, input)| (name, input)))
    }

    pub(super) fn redirect(&mut self, issue: Option<PlaceholderError>) -> bool {
        self.redirects += 1;
        match issue {
            Some(PlaceholderError::Output) => {
                self.advice = (self.redirects > 1).then_some(Advice::MaskedOutput);
            }
            Some(PlaceholderError::Path) if self.redirects > 1 => {
                self.advice = Some(Advice::File {
                    image: false,
                    project: false,
                });
            }
            _ => {}
        }
        self.redirects <= MAX_REDIRECTS
    }

    pub(super) fn pending_retry(&self) -> bool {
        self.redirects > 0 || !self.stalled.is_empty()
    }

    pub(super) fn nudge(&self, tools: &[LlmTool]) -> Option<LlmMessage> {
        let advice = self.advice.as_ref()?;
        let tools = PromptToolContext { tools };
        let mut text = String::from("[TOOL_LOOP_NUDGE]\n");
        if self.redirects > 0 {
            text.push_str(&format!(
                "Skipped unchanged or invalid proposals ({}). ",
                self.redirects
            ));
        }
        text.push_str(
            "Do not repeat the same call. Respect permissions and never bypass a denial. ",
        );
        match advice {
            Advice::File { image, project } => {
                let candidates = if *project {
                    &["list_project_files", "glob_search"][..]
                } else {
                    &["list_workspace_files", "glob_workspace", "list_dir", "glob"][..]
                };
                let visible = tools.visible_names(candidates);
                text.push_str("Check the selected root and the original source. Copy the exact path from a successful result. Never guess paths or expand masks. ");
                if !visible.is_empty() {
                    text.push_str(&format!("Within the authorized folder or project, inspect the parent or search by filename with {}. ", visible.join(" or ")));
                }
                if *image {
                    text.push_str("For view_image use one source only. For a screenshot use the returned file_path (add project_id only for a project-relative file). For a chat attachment verify message_id and zero-based image_index. For a library image use only image_library_id. ");
                }
            }
            Advice::MaskedOutput => text.push_str("Preserve masked values at their source. Use a smaller edit or a local field reference. Do not send placeholders to a different writer or shell. "),
            Advice::Address => text.push_str("Keep successful pages. Check failed URLs against the original link or a verified public source. For public pages use an available browser fallback when suggested. Never bypass a policy block. "),
            Advice::Access => text.push_str("Leave the denied operation alone. Continue independent work using already authorized information. "),
            Advice::DraftConflict => text.push_str("Preserve the pending draft and source. Stop editing this file until the user has reviewed the conflict. Report what remains unresolved. "),
            Advice::DraftTarget if tools.has("doc_draft") => text.push_str("For doc_draft use only the original document's exact artifact_id from a successful read or its verified file_path. A sheet ID, version or preview path is not a document ID. Never guess a target. "),
            Advice::SheetOperation if tools.has("doc_draft") => text.push_str("Check the failing ops entry against the doc_draft schema. Use xlsx_set_range for a rectangular values matrix. For formulas use xlsx_set_cell with sheet, address and formula, or xlsx_fill_formula with sheet, range and one top-left formula. Include all intended edits together. "),
            Advice::DraftTarget | Advice::SheetOperation => text.push_str("The draft failed. Check the available document tools and report any unresolved edits. "),
            Advice::UnknownTool if tools.has("search_tools") => text.push_str("Use search_tools to discover an available capability and check its schema. "),
            Advice::UnknownTool | Advice::Failure => text.push_str("Check the diagnostic and available tool schemas. Resolve the cause or choose a different supported operation. "),
            Advice::Reuse => text.push_str("Reuse the unchanged result. Continue with the next missing step or answer from the evidence. Do not repeat side effects. "),
        }
        if self.redirects >= MAX_REDIRECTS {
            text.push_str("Unless you have a genuinely different next step, call finish_task now with status partial or blocked. Describe verified progress and the specific missing input in the user's language. ");
        } else if self.redirects > 0 {
            text.push_str("Take a different step to gather new evidence before retrying. If no authorized route remains, report the specific blocker with finish_task. ");
        }
        text.push_str("Do not mention this internal reminder.");
        Some(LlmMessage::text(LlmRole::User, text))
    }

    pub(super) fn blocked_summary(&self) -> &'static str {
        match self.advice {
            Some(Advice::File { image: true, .. }) => {
                "我还没能查看到这张图片。请直接附上图片，或告诉我它在已选文件夹里的位置。"
            }
            Some(Advice::File { .. }) => {
                "我还没能确认文件位置。请提供文件在已选目录里的相对路径，或直接附上文件。"
            }
            Some(Advice::MaskedOutput) => {
                "待写入的内容或命令仍含脱敏占位符。为避免把占位符写进文件或当作命令执行，我已跳过这一步。"
            }
            Some(Advice::Address) => "我还没能读取目标页面。请核对链接，或直接发来需要处理的内容。",
            Some(Advice::Access) => "这一步需要当前范围以外的访问权限，我没有执行该操作。",
            _ => "我还没能确认任务已完成。已有的执行结果保留在本次对话中。",
        }
    }
}
