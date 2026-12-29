//! One expandable transcript block per tool batch. Only a short description,
//! the tool identity and its actual outcome survive the permission prompt.
use super::{fit, row, with_screen, Row, Style};
use crossterm::event::{Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind};
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use unicode_width::UnicodeWidthStr;
use worldbase_privacy::Redactor;
use worldbase_protocol::types::{ToolCallRecord, ToolResultRecord};

// The caller applies the same redaction as the confirmation dialog. Pick
// identifying fields explicitly: never dump a write body, a patch or stdin.
pub(crate) fn description(name: &str, args: &Value) -> String {
    let field = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| args[*key].as_str().map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or("")
    };
    let path = field(&["file_path", "path", "file", "dir_path", "directory", "root"]);
    let query = field(&["pattern", "query", "keyword", "search_query", "glob"]);
    let (verb, target) = match name {
        "read_file" | "read_workspace_file" | "read_project_file" => ("读取", path),
        "write_file" | "write_workspace_file" | "write_project_file" => ("写入", path),
        "edit_file" | "edit_workspace_file" | "edit_project_file" => ("编辑", path),
        "apply_patch" | "patch_file" | "patch_workspace_file" | "patch_project_file" => {
            ("应用补丁", path)
        }
        "list_dir"
        | "list_files"
        | "list_workspace_files"
        | "list_project_files"
        | "list_directory" => ("列出目录", if path.is_empty() { "." } else { path }),
        "run_workspace_command"
        | "run_project_command"
        | "run_shell_command"
        | "local_run_command" => ("执行", field(&["command", "cmd"])),
        "get_command_status" | "get_workspace_command_status" => {
            ("查看命令进度", field(&["command_id", "task_id"]))
        }
        "grep" | "grep_search" | "grep_workspace" | "search_files" => ("搜索内容", query),
        "glob" | "glob_workspace" | "glob_search" => ("查找文件", query),
        "search_tools" => ("查找工具", query),
        "web_search" | "search_web" => ("搜索网页", query),
        "search_conversations" | "search_transcript" | "recall_context" => ("搜索上下文", query),
        "fetch_webpage" | "web_fetch" | "open_url" => {
            let url = args["urls"][0].as_str().unwrap_or_else(|| field(&["url"]));
            ("访问网页", url.split(['?', '#']).next().unwrap_or(""))
        }
        "view_image" => ("查看图片", path),
        "doc_parse" => ("解析文档", path),
        "doc_write" | "doc_draft" => ("编写文档", path),
        "skill_list" => ("列出技能", ""),
        "skill_run" => ("使用技能", field(&["skill_name", "name"])),
        "project_list" => ("列出项目", ""),
        "get_project_status" => ("检查项目状态", field(&["project_id"])),
        "coding_apply" => ("应用文件改动", path),
        "coding_lsp" => ("检查代码", path),
        "coding_fix_dependencies" => ("修复依赖", path),
        "generate_image" => ("生成图片", ""),
        "generate_video" => ("生成视频", ""),
        "coding_verify" => ("验证改动", path),
        "ask_user" => ("等待回答", ""),
        "finish_task" => ("整理任务结果", ""),
        "spawn_subagents" | "delegate_tasks" => ("分派子任务", ""),
        _ if !path.is_empty() => ("处理", path),
        _ if !query.is_empty() => ("查询", query),
        _ => ("执行操作", field(&["action", "operation", "project_id"])),
    };
    fit(format!("{verb} {target}").trim_end(), 180)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Running(Instant),
    Done,
    Failed,
    Stopped,
    Missing,
}

struct Call {
    id: String,
    name: String,
    action: String,
    elapsed: Option<Duration>,
    state: State,
}

impl Call {
    fn running(&self) -> bool {
        matches!(self.state, State::Running(_))
    }

    fn detail(&self, prefix: &str, width: usize) -> Row {
        let (icon, color, state) = match self.state {
            State::Running(_) => ("◌", Style::Star, "运行中"),
            State::Done => ("✓", Style::Action, "完成"),
            State::Failed => ("×", Style::Error, "失败"),
            State::Stopped => ("◼", Style::Muted, "已停止"),
            State::Missing => ("?", Style::Muted, "未记录结果"),
        };
        let tail = match self.elapsed {
            _ if width < 36 => String::new(),
            None => state.into(),
            Some(_) if width < 56 => state.into(),
            Some(d) if d < Duration::from_secs(1) => format!("{state}  {}ms", d.as_millis()),
            Some(d) => format!("{state}  {:.1}s", d.as_secs_f32()),
        };
        let line = row(color, format!("{prefix}{icon} "));
        let room = width.saturating_sub(line.1.width() + tail.width() + 4);
        let name = fit(&self.name, (room / 2).clamp(8, 34));
        let target = fit(&self.action, room.saturating_sub(name.width()));
        line.then(Style::Brand, &name)
            .then(Style::Plain, "  ")
            .then(Style::Plain, &target)
            .right(
                if self.state == State::Failed {
                    color
                } else {
                    Style::Muted
                },
                &tail,
                width,
            )
    }
}

#[derive(Default)]
pub(super) struct Group {
    calls: Vec<Call>,
    expanded: bool,
    historical: bool,
}

impl Group {
    pub(super) fn expandable(&self) -> bool {
        self.historical || self.calls.len() > 1
    }

    fn active(&self) -> bool {
        !self.historical && self.calls.iter().any(Call::running)
    }

    pub(super) fn rows(&self, width: usize) -> Vec<Row> {
        if !self.expandable() {
            return vec![self.calls[0].detail("", width)];
        }
        let total = self.calls.len();
        let running = self.calls.iter().filter(|c| c.running()).count();
        let missing = self
            .calls
            .iter()
            .filter(|c| c.state == State::Missing)
            .count();
        let failed = self
            .calls
            .iter()
            .filter(|c| c.state == State::Failed)
            .count();
        let stopped = self
            .calls
            .iter()
            .filter(|c| c.state == State::Stopped)
            .count();
        let (arrow, hint) = if self.expanded {
            ("▾", "F6 收起")
        } else {
            ("▸", "F6 展开")
        };
        let mut line = row(
            Style::Action,
            format!("{arrow} {}/{total}", total - running - missing),
        );
        let status = if failed > 0 {
            format!("{failed} 项失败")
        } else if missing > 0 {
            format!("{missing} 项未记录结果")
        } else if stopped > 0 {
            format!("{stopped} 项停止")
        } else if total == 1 {
            "已完成".into()
        } else if running == 0 {
            "全部完成".into()
        } else {
            format!("{running} 项运行中")
        };
        let tint = if failed > 0 {
            Style::Error
        } else if running > 0 || missing > 0 {
            Style::Star
        } else {
            Style::Muted
        };
        let room = width.saturating_sub(line.1.width() + hint.width() + 4);
        if self.expanded || running == 0 {
            line = line.then(tint, &format!("  {status}"));
            if !self.expanded && room > status.width() + 10 {
                let focus = self
                    .calls
                    .iter()
                    .find(|c| c.state == State::Failed)
                    .unwrap_or(&self.calls[0]);
                let text = if self.historical {
                    let mut names = Vec::new();
                    for call in &self.calls {
                        if !names.contains(&call.name.as_str()) {
                            if names.len() == 3 {
                                names.push("…");
                                break;
                            }
                            names.push(call.name.as_str());
                        }
                    }
                    names.join(" · ")
                } else if self.calls.iter().all(|c| c.name == focus.name) && failed == 0 {
                    focus.name.clone()
                } else {
                    format!("{}  {}", focus.name, focus.action)
                };
                line = line.then(Style::Muted, "  ·  ").then(
                    Style::Plain,
                    &fit(&text, room.saturating_sub(status.width() + 5)),
                );
            }
        } else if let Some(call) = self.calls.iter().find(|c| c.running()) {
            let reserved = if failed > 0 && room >= 36 {
                status.width() + 2
            } else {
                0
            };
            if reserved > 0 {
                line = line.then(tint, &format!("  {status}"));
            }
            let available = room.saturating_sub(reserved);
            let name = fit(&call.name, (available / 2).min(28));
            let target = fit(&call.action, available.saturating_sub(name.width() + 2));
            line = line
                .then(Style::Brand, &format!("  {name}"))
                .then(Style::Plain, &format!("  {target}"));
        }
        let mut rows = vec![line.right(Style::Muted, hint, width)];
        if self.expanded {
            rows.extend(self.calls.iter().map(|call| call.detail("  ", width)));
        }
        rows
    }
}

/// Consecutive tool steps between two visible messages share a single row.
#[derive(Default)]
pub(crate) struct HistoryTools(Vec<Call>);

impl HistoryTools {
    /// Scope receipts to one assistant step, even if adjacent steps reuse an
    /// ID. Never retain arguments or result bodies in the screen's cache.
    pub(crate) fn append(&mut self, calls: Vec<ToolCallRecord>, results: Vec<ToolResultRecord>) {
        let mut outcomes = HashMap::new();
        for result in results {
            let id = result.tool_call_id.trim();
            if !id.is_empty() {
                let state = if result.is_error {
                    State::Failed
                } else {
                    State::Done
                };
                outcomes
                    .entry(id.to_owned())
                    .or_insert((state, result.duration_ms.map(Duration::from_millis)));
            }
        }
        self.0.extend(calls.into_iter().map(|mut call| {
            let (state, elapsed) = outcomes
                .remove(call.id.trim())
                .unwrap_or((State::Missing, None));
            Redactor::default().json(&mut call.args);
            Call {
                id: call.id,
                name: fit(&call.name, 80),
                action: description(&call.name, &call.args),
                elapsed,
                state,
            }
        }));
    }

    pub(crate) fn flush(&mut self) {
        if self.0.is_empty() {
            return;
        }
        with_screen(|s| {
            s.push(Style::Muted, "");
            s.transcript.back_mut().unwrap().tools = Some(Group {
                calls: std::mem::take(&mut self.0),
                historical: true,
                expanded: false,
            });
        });
    }
}

pub(crate) fn tool_start(id: &str, name: &str, action: String) {
    with_screen(|s| {
        // Permission or child-agent notices can separate a batch's events.
        let group = s
            .transcript
            .iter()
            .rposition(|b| b.tools.as_ref().is_some_and(Group::active));
        let index = group.unwrap_or_else(|| {
            s.push(Style::Muted, "");
            let i = s.transcript.len() - 1;
            s.transcript[i].tools = Some(Group::default());
            i
        });
        let block = &mut s.transcript[index];
        block.tools.as_mut().unwrap().calls.push(Call {
            id: id.to_owned(),
            name: fit(name, 80),
            action,
            state: State::Running(Instant::now()),
            elapsed: None,
        });
        block.rendered.clear();
        s.last_busy = None;
    });
}

fn finish(id: Option<&str>, outcome: State, duration_ms: Option<u64>) {
    with_screen(|s| {
        for block in s.transcript.iter_mut().rev() {
            let Some(group) = &mut block.tools else {
                continue;
            };
            for call in &mut group.calls {
                let State::Running(start) = call.state else {
                    continue;
                };
                if id.map_or(true, |id| id == call.id) {
                    call.elapsed = Some(
                        duration_ms
                            .map(Duration::from_millis)
                            .unwrap_or_else(|| start.elapsed()),
                    );
                    call.state = outcome;
                    block.rendered.clear();
                    s.last_busy = None;
                    if id.is_some() {
                        return;
                    }
                }
            }
        }
    });
}

pub(crate) fn tool_done(id: &str, failed: bool, duration_ms: Option<u64>) {
    finish(
        Some(id),
        if failed { State::Failed } else { State::Done },
        duration_ms,
    );
}

pub(crate) fn stop_tools() {
    finish(None, State::Stopped, None);
}

pub(crate) fn toggle_tools(event: &Event) -> bool {
    let click = match event {
        Event::Key(k) if k.kind != KeyEventKind::Release && k.code == KeyCode::F(6) => None,
        Event::Mouse(m) if m.kind == MouseEventKind::Down(MouseButton::Left) => Some(m.row),
        _ => return false,
    };
    super::UI.with(|cell| {
        let mut s = cell.borrow_mut();
        let Some(&(_, index)) = s
            .tool_rows
            .iter()
            .rev()
            .find(|(y, _)| click.map_or(true, |row| row == *y))
        else {
            return false;
        };
        let header = s.tool_rows.iter().find(|(_, i)| *i == index).unwrap().0;
        let Some(block) = s.transcript.get_mut(index) else {
            return false;
        };
        let Some(tools) = block.tools.as_mut() else {
            return false;
        };
        tools.expanded = !tools.expanded;
        let count = tools.calls.len();
        let expanded = tools.expanded;
        block.rendered.clear();
        // If the transcript fills the window, revealing rows can push the
        // group's own collapse control past the masthead. Keep it in view.
        s.scroll = if !expanded {
            s.scroll.saturating_sub(count)
        } else if s.scroll > 0 {
            s.scroll + count
        } else {
            count.saturating_sub(usize::from(header.saturating_sub(3)))
        };
        s.last_busy = None;
        true
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tui::{Panel, Screen, UI};
    use serde_json::json;
    use std::cell::RefCell;

    #[test]
    fn descriptions_only_include_the_relevant_target() {
        let args = json!({"file_path":"文档.md", "content":"private body", "stdin":"sensitive"});
        assert_eq!(description("write_workspace_file", &args), "写入 文档.md");
        let url = json!({"urls":["https://example.org/page?key=secret#section"]});
        assert_eq!(
            description("web_fetch", &url),
            "访问网页 https://example.org/page"
        );
        let args = json!({"path":"a\n\u{1b}[2Jb"});
        assert!(!description("read_file", &args).contains(char::is_control));
    }

    #[tokio::test]
    async fn replay_pairs_only_local_receipts_and_never_exposes_private_payloads() {
        use worldbase_memory::Store;

        let db = Store::open(std::path::Path::new(":memory:")).unwrap();
        let id = db.create_conversation("history", None).unwrap().id;
        let rows = [
            json!({"role":"assistant","content":"## Inspect","toolCalls":[
                {"id":"a","name":"read_file","args":{"path":"one.txt"}},
                {"id":"b","name":"write_file","args":{"path":"two.txt","content":"hidden body"}},
                {"id":"c","name":"read_file","args":{"path":"three.txt"}}
            ]}),
            json!({"role":"user","content":"","toolResults":[
                {"toolCallId":"b","name":"write_file","content":"hidden error","isError":true,"durationMs":420}
            ]}),
            json!({"role":"user","content":"","toolResults":[
                {"toolCallId":"a","name":"read_file","content":"hidden result"}
            ]}),
            json!({"role":"assistant","content":"","toolCalls":[
                {"id":"a","name":"read_file","args":{"path":"four.txt"}}
            ]}),
            json!({"role":"user","content":"","toolResults":[
                {"toolCallId":"a","name":"read_file","content":"hidden bytes","durationMs":42}
            ]}),
            json!({"role":"user","content":"next"}),
            json!({"role":"assistant","content":"","toolCalls":[
                {"id":"c","name":"web_fetch","args":{"url":"https://example.org/page?key=hidden"}}
            ]}),
            json!({"role":"user","content":"","toolResults":[
                {"toolCallId":"c","name":"web_fetch","content":"hidden html","durationMs":1500}
            ]}),
        ];
        for raw in rows {
            db.append_message(&id, &serde_json::from_value(raw).unwrap())
                .unwrap();
        }
        UI.scope(RefCell::new(Screen::default()), async {
            let frame = || UI.with(|s| s.borrow_mut().compose(Panel::default(), 88, 18).0);
            crate::session::history(&db, &id, 50).unwrap();
            let initial = frame();
            assert_eq!(
                initial.iter().filter(|r| r.1.contains("F6 展开")).count(),
                2
            );
            assert!(initial[3].1.contains("Inspect"));
            assert!(initial[4].1.contains("3/4") && initial[4].1.contains("1 项失败"));
            assert!(initial.iter().all(|r| !r.1.contains(".txt")));
            assert!(toggle_tools(&Event::Key(KeyCode::F(6).into())));
            let single = frame();
            assert!(single
                .iter()
                .any(|r| r.1.contains("访问网页") && r.1.contains("1.5s")));
            assert!(toggle_tools(&Event::Mouse(crossterm::event::MouseEvent {
                kind: MouseEventKind::Down(MouseButton::Left),
                column: 5,
                row: 4,
                modifiers: crossterm::event::KeyModifiers::NONE,
            })));
            stop_tools();
            let expanded = frame();
            assert!(expanded[5].1.contains("one.txt") && expanded[5].1.ends_with("完成"));
            assert!(expanded[6].1.contains("two.txt") && expanded[6].1.ends_with("失败  420ms"));
            assert!(expanded[7].1.contains("three.txt") && expanded[7].1.ends_with("未记录结果"));
            assert!(expanded[8].1.contains("four.txt") && expanded[8].1.ends_with("完成  42ms"));
            assert!(expanded
                .iter()
                .all(|r| !r.1.contains("hidden") && !r.1.contains("运行中")));

            // A partial page starts on an orphan receipt. Never associate
            // that receipt with a later group or persist an open UI state.
            crate::tui::reset();
            crate::session::history(&db, &id, 4).unwrap();
            let partial = frame();
            assert!(partial[3].1.contains("next") && partial[4].1.contains("F6 展开"));
            assert!(partial
                .iter()
                .all(|r| !r.1.contains("hidden") && !r.1.contains("F6 收起")));
        })
        .await;
    }

    #[tokio::test]
    async fn individual_failures_and_stops_survive_reopening_a_batch_in_a_short_window() {
        UI.scope(RefCell::new(Screen::default()), async {
            tool_start("a", "read_file", "读取 a".into());
            tool_start("b", "read_file", "读取 b".into());
            tool_start("c", "read_file", "读取 c".into());
            tool_done("b", true, Some(210));
            tool_done("b", false, None); // A later ordered result must not overwrite progress.
            tool_done("c", false, None);
            stop_tools();
            let frame = || UI.with(|s| s.borrow_mut().compose(Panel::default(), 80, 10).0);
            with_screen(|s| {
                for i in 0..6 {
                    s.push(Style::Plain, &format!("line {i}"));
                }
            });
            let collapsed = frame();
            assert!(collapsed[3].1.contains("3/3") && collapsed[3].1.contains("1 项失败"));
            let f6 = Event::Key(KeyCode::F(6).into());
            assert!(toggle_tools(&f6));
            let expanded = frame();
            assert!(expanded[3].1.contains("F6 收起"));
            assert!(expanded[5].1.contains("210ms"));
            for (row, state) in expanded[4..7].iter().zip(["已停止", "失败", "完成"]) {
                assert!(row.1.contains(state));
            }
            assert!(toggle_tools(&f6));
            assert_eq!(frame()[3].1, collapsed[3].1);
        })
        .await;
    }
}
