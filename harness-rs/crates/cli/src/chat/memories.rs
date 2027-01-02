//! Facts follow the shared preferences. Conversation search needs a
//! separate grant. Session controls never override the narrower host mode.
use super::Options;
use anyhow::{bail, ensure, Result};
use worldbase_memory::Store;
use worldbase_protocol::types::MemoryMode;

#[derive(Default)]
pub(super) struct Control {
    // Before the first message this is passed to the atomic conversation
    // constructor. After that always consult the live mode, including changes
    // made from the desktop while this process is running.
    pub(super) initial: MemoryMode,
}

fn label(mode: MemoryMode) -> &'static str {
    match mode {
        MemoryMode::Normal => "读写",
        MemoryMode::ReadOnly => "只读",
        MemoryMode::Off => "关闭",
        MemoryMode::WriteOnly => "只更新",
    }
}

impl Control {
    pub(super) fn command(
        &mut self,
        store: &Store,
        id: Option<&str>,
        opts: &Options,
        args: &str,
    ) -> Result<Vec<String>> {
        let allowed = opts.tools()?;
        let choice = match args {
            "" => None,
            "on" => Some(MemoryMode::Normal),
            "read-only" => Some(MemoryMode::ReadOnly),
            "off" => Some(MemoryMode::Off),
            _ => bail!("用法 /memories [on|read-only|off]"),
        };
        let settings = store.memory_preferences()?;
        if let Some(mode) = choice {
            ensure!(
                !opts.plan || mode == MemoryMode::Off,
                "计划模式下记忆已停用。先用 /plan off 退出计划模式。"
            );
            let limit = opts.memory_limit();
            ensure!(
                mode.narrow(limit.can_read(), limit.can_update()) == mode,
                "启动时限制了记忆权限，不能在本次进程中放宽。"
            );
            if let Some(id) = id {
                if mode == MemoryMode::ReadOnly && opts.memory_read_only {
                    store.restrict_conversation_memory(id, mode)?;
                } else {
                    store.conversation_memory(id, Some(mode))?;
                }
            } else {
                self.initial = mode;
            }
        }
        let mode = match id {
            Some(id) => store.conversation_memory(id, None)?,
            None => self.initial,
        };
        let (local, history) = opts.memory_grants(&allowed, settings.cli_history);
        let limit = opts.memory_limit();
        let effective = mode.narrow(limit.can_read(), limit.can_update()).narrow(
            local && settings.use_memory,
            local && settings.update_memory,
        );
        let mut lines = vec![format!(
            "本会话设定  {}  ·  CLI 可用范围  {}  ·  跨会话查找  {}",
            label(mode),
            label(effective),
            if history && effective.can_read() {
                "已授权"
            } else {
                "关闭"
            }
        )];
        if effective.can_read() && crate::profiles::embedding::ready(store) {
            lines.push("终端向量查询已获授权。普通查询经处理后可发往桌面所选向量服务。".into());
        }
        if opts.plan {
            lines.push("计划模式下停用记忆。".into());
        } else if mode == MemoryMode::Off {
            lines.push("本会话仍保存在本机，其他对话不能通过记忆查找它。".into());
        } else if limit != MemoryMode::Normal {
            lines.push(format!("本次启动限制为{}。", label(limit)));
        } else if mode != effective {
            lines.push("全局记忆设置限制了本会话的读写范围。".into());
        }
        if effective == MemoryMode::Normal {
            if let Some(id) = id {
                if let Some([user, agent, project, inferred]) =
                    store.conversation_memory_review(id)?.provided_counts()
                {
                    lines.push(format!(
                        "最近一次提供给模型  个人 {user}  ·  助手 {agent}  ·  项目 {project}  ·  经验推断 {inferred}"
                    ));
                }
            }
        }
        lines.push("仅调整本会话，仍受助手与工具权限限制。跨会话查找可在桌面记忆设置中授权，也可使用 --memory-history 单次授权。".into());
        Ok(lines)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_is_read_only_and_first_message_honors_an_explicit_choice() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let opts = Options::default();
        let mut control = Control::default();
        assert!(control.command(&store, None, &opts, "").unwrap()[0].contains("CLI 可用范围  读写"));
        control.command(&store, None, &opts, "read-only").unwrap();
        assert!(store.list_conversations(5).unwrap().is_empty());
        assert_eq!(opts.memory_grants(&[], false), (true, false));
        let chat = store
            .create_conversation_with_memory("test", None, control.initial)
            .unwrap();
        assert_eq!(store.live_memory_mode(Some(&chat.id)), MemoryMode::ReadOnly);
        let id = Some(chat.id.as_str());
        control.command(&store, id, &opts, "on").unwrap();
        store.note_prompt_scopes(&chat.id, ["user", "project"].into_iter(), 1);
        let status = control.command(&store, id, &opts, "").unwrap().join("\n");
        assert!(
            status.contains("个人 1") && status.contains("项目 1") && status.contains("经验推断 1")
        );
        store
            .conversation_memory(&chat.id, Some(MemoryMode::Off))
            .unwrap();
        let status = control.command(&store, id, &opts, "").unwrap().join("\n");
        assert!(status.contains("CLI 可用范围  关闭") && !status.contains("个人 1"));
        let readonly = Options {
            memory_read_only: true,
            ..Default::default()
        };
        assert!(control.command(&store, id, &readonly, "on").is_err());
        control.command(&store, id, &readonly, "read-only").unwrap();
        assert_eq!(store.live_memory_mode(id), MemoryMode::Off);
        let off = Options {
            no_memory: true,
            ..Default::default()
        };
        assert!(control.command(&store, None, &off, "read-only").is_err());
        assert!(control.command(&store, None, &off, "").unwrap()[0].contains("CLI 可用范围  关闭"));
    }

    #[test]
    fn a_slash_command_never_enables_history_or_bypasses_plan_or_tool_restrictions() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let mut control = Control::default();
        let mut opts = Options::default();
        assert!(control
            .command(&store, None, &opts, "on --memory-history")
            .is_err());
        assert!(control
            .command(&store, Some("missing"), &opts, "on")
            .is_err());
        assert_eq!(opts.memory_grants(&[], false), (true, false));
        control.command(&store, None, &opts, "on").unwrap();
        opts.plan = true;
        opts.memory_history = true;
        assert_eq!(opts.memory_grants(&[], true), (false, false));
        assert!(control.command(&store, None, &opts, "on").is_err());
        control.command(&store, None, &opts, "off").unwrap();
        assert_eq!(control.initial, MemoryMode::Off);
        opts.plan = false;
        assert_eq!(
            opts.memory_grants(&["memory_search".into()], true),
            (true, false)
        );
        let status = control.command(&store, None, &opts, "").unwrap();
        assert!(status[0].contains("跨会话查找  关闭"));
    }
}
