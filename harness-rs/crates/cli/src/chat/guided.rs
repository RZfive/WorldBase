//! Collect missing slash-command arguments. The normal handlers still own
//! validation and all changes, including attaching images and saving titles.
use super::Chat;
use crate::{
    terminal::{choose, compact, Editor, Input},
    tui::line,
};
use anyhow::Result;

pub(super) fn argument(chat: &Chat, name: &str) -> Result<Option<String>> {
    match name {
        "rename" => {
            let Some(conversation) = &chat.current else {
                line("还没有当前会话。先发送一条消息，或用 /resume 继续已有会话，再用 /rename 改名。");
                return Ok(None);
            };
            let hint = format!(
                "Enter 保存 · Esc 取消 · 原标题  {}",
                compact(&conversation.title, 60)
            );
            prompt(Editor::default(), "新标题 › ", &hint)
        }
        "image" => image(chat),
        "skill" => skill(chat),
        _ => Ok(None),
    }
}

fn prompt(mut editor: Editor, title: &str, hint: &str) -> Result<Option<String>> {
    loop {
        let Input::Submit(value) = editor.read(title, hint, &[])? else {
            return Ok(None);
        };
        let value = value.trim();
        if !value.is_empty() && !value.contains(char::is_control) {
            return Ok(Some(value.to_owned()));
        }
        line("请输入一行内容，或按 Esc 取消。");
    }
}

fn image(chat: &Chat) -> Result<Option<String>> {
    let count = chat.opts.images.len();
    if count > 0 {
        let mut actions = Vec::new();
        if count < 8 {
            actions.push("继续添加图片".to_owned());
        }
        let clear = actions.len();
        actions.push(format!("清除已附加的 {count} 张图片"));
        match choose(&format!("下一轮图片  {count}/8"), &actions)? {
            Some(i) if i == clear => return Ok(Some("clear".into())),
            Some(_) => {}
            None => return Ok(None),
        }
    }
    let Some(value) = prompt(
        Editor::for_workspace(&chat.root),
        "图片路径 › ",
        "输入 @ 后按 Tab 补全工作区路径，或粘贴完整路径 · Esc 取消",
    )?
    else {
        return Ok(None);
    };
    match value.strip_prefix('@') {
        Some("") => {
            line("请用 /image 重新输入，在 @ 后按 Tab 选择工作区图片。");
            Ok(None)
        }
        // A file selected by completion must never trigger the clear action.
        Some("clear") => Ok(Some("./clear".into())),
        Some(path) => Ok(Some(path.to_owned())),
        None => Ok(Some(value)),
    }
}

fn skill(chat: &Chat) -> Result<Option<String>> {
    let mut skills = chat.hub.skills.list()?;
    skills.retain(|s| s.name != "off" && !s.instructions.trim().is_empty());
    if skills.is_empty() {
        line("暂无可用技能。将 SKILL.md 放入 .worldbase/skills/技能名/，再用 /skill 选择。");
        if !chat.opts.skills.is_empty() {
            line("用 /skill off 清除已失效的选择。");
        }
        return Ok(None);
    }
    let mut labels: Vec<_> = skills
        .iter()
        .map(|s| {
            let mark = if chat.opts.skills.contains(&s.name) {
                "✓ "
            } else {
                ""
            };
            let name = compact(&s.name, 100);
            if s.description.trim().is_empty() {
                format!("{mark}{name}")
            } else {
                format!("{mark}{name}  ·  {}", compact(&s.description, 100))
            }
        })
        .collect();
    labels.push("off  ·  停用全部技能".into());
    Ok(choose("选择技能", &labels)?.map(|i| {
        skills
            .get(i)
            .map_or_else(|| "off".to_owned(), |s| s.name.clone())
    }))
}

/// Only argument-free queries. Pairing, invitations and access decisions
/// always need an explicit command.
pub(super) fn connect() -> Result<Option<String>> {
    let queries = [
        ("directory", "账号概览"),
        ("devices", "设备和在线状态"),
        ("groups", "在线群和成员"),
        ("requests", "待审核申请"),
        ("models", "账号模型与套餐"),
        ("usage", "账号用量"),
        ("preferences", "显示偏好"),
    ];
    let labels: Vec<_> = queries
        .iter()
        .map(|(id, label)| format!("{label}  ·  {id}"))
        .collect();
    Ok(choose("WorldBase Connect · 只读查询", &labels)?.map(|i| queries[i].0.to_owned()))
}

pub(super) enum Next {
    Draft(&'static str),
    Command(&'static str),
}

pub(super) fn next(context: crate::commands::Context, attached: bool) -> Result<Option<Next>> {
    use Next::*;
    let mut rows = Vec::new();
    if !context.ready {
        rows.extend([
            (
                "接入 API 或本机模型     /provider add",
                Command("/provider add"),
            ),
            ("选择已有模型            /model", Command("/model")),
            (
                "创建外部配置文件        /provider init",
                Command("/provider init"),
            ),
        ]);
    } else {
        if attached {
            rows.push((
                "分析已附加的图片        填入草稿",
                Draft("请分析附件中的图片，指出需要关注的细节。"),
            ));
        }
        if context.plan {
            rows.push((
                "梳理实现方案            填入草稿",
                Draft("请分析当前项目，列出实现步骤、涉及的文件和验证方法。"),
            ));
            rows.push(("退出计划模式            /plan off", Command("/plan off")));
        } else {
            if context.session {
                rows.push(("检查工作区改动          /diff", Command("/diff")));
                rows.push((
                    "验证已完成的工作        填入草稿",
                    Draft("请检查刚才的改动，运行相关测试，再说明还有哪些风险。"),
                ));
            } else {
                rows.push((
                    "了解当前项目            填入草稿",
                    Draft("请梳理当前项目的目录结构、关键入口和启动方式。"),
                ));
            }
            rows.push(("先制定只读计划          /plan on", Command("/plan on")));
        }
        rows.push(("给下一条消息附图        /image", Command("/image")));
        rows.push(("切换对话模型            /model", Command("/model")));
    }
    rows.push(("继续历史会话            /resume", Command("/resume")));
    let labels = rows
        .iter()
        .map(|(label, _)| label.to_string())
        .collect::<Vec<_>>();
    let Some(index) = choose("下一步", &labels)? else {
        return Ok(None);
    };
    Ok(Some(rows.remove(index).1))
}
