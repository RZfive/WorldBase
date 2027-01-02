//! Explicit local maintenance. The interactive /memory command remains a search.
//! The desktop and terminal must present and confirm the same store-owned plan.
use super::cell;
use crate::tui::output;
use anyhow::{Context, Result};
use clap::{Args, Subcommand};
use serde_json::{json, Value};
use worldbase_memory::Store;

#[derive(Subcommand)]
pub enum Command {
    /// 在本机整理旧的工具顺序。仅预览不写入，确认后可跨端撤销
    #[command(
        after_help = "示例\n  worldbase memory organize preview --project demo\n  worldbase memory organize apply --project demo --token <预览摘要>\n  worldbase memory organize history\n  worldbase memory organize inspect --batch-id <批次 ID>\n  worldbase memory organize undo --batch-id <批次 ID>"
    )]
    Organize {
        #[command(subcommand)]
        action: Action,
    },
}

#[derive(Subcommand)]
pub enum Action {
    /// 预览分组、重复数和影响范围。默认检查所有项目和 Agent
    Preview(Scope),
    /// 确认归档。必须与预览的范围和摘要完全一致
    Apply {
        #[command(flatten)]
        scope: Scope,
        /// 本次预览返回的摘要
        #[arg(long, value_name = "TOKEN", value_parser = required)]
        token: String,
    },
    /// 查看仍可撤销的整理批次，包括桌面端的操作
    History,
    /// 回看指定批次的实际分组和证据计数
    Inspect(Batch),
    /// 恢复指定批次的原始记录。已有修改时中止
    Undo(Batch),
}

#[derive(Args)]
pub struct Batch {
    /// history 列出的批次 ID
    #[arg(long, value_name = "ID", value_parser = required)]
    batch_id: String,
}

fn required(value: &str) -> Result<String, String> {
    if value.is_empty() || value != value.trim() || value.chars().any(char::is_control) {
        return Err("参数不能为空或含有首尾空白、控制字符".into());
    }
    Ok(value.to_owned())
}

#[derive(Args)]
pub struct Scope {
    /// 仅检查指定项目，省略 ID 时检查全部项目
    #[arg(long, value_name = "ID", conflicts_with = "agent", value_parser = required)]
    project: Option<Option<String>>,
    /// 仅检查指定 Agent，省略 ID 时检查全部 Agent
    #[arg(long, value_name = "ID", value_parser = required)]
    agent: Option<Option<String>>,
}

impl Scope {
    fn params(self, action: &str) -> Value {
        let mut params = json!({"action":action});
        let selected = self
            .project
            .map(|id| ("project", id))
            .or_else(|| self.agent.map(|id| ("agent", id)));
        if let Some((kind, id)) = selected {
            params["scopeType"] = json!(kind);
            if let Some(id) = id {
                params["scopeId"] = json!(id);
            }
        }
        params
    }
}

impl Action {
    fn params(self) -> Value {
        match self {
            Self::Preview(scope) => scope.params("preview"),
            Self::Apply { scope, token } => {
                let mut params = scope.params("apply");
                params["token"] = json!(token);
                params
            }
            Self::History => json!({"action":"history"}),
            Self::Inspect(batch) => json!({"action":"inspect","batchId":batch.batch_id}),
            Self::Undo(batch) => json!({"action":"undo","batchId":batch.batch_id}),
        }
    }
}

pub fn execute(Command::Organize { action }: Command, json: bool) -> Result<()> {
    let read_only = matches!(
        action,
        Action::Preview(_) | Action::History | Action::Inspect(_)
    );
    let params = action.params();
    let result = if read_only {
        Store::read_trace_plan(params.clone())
    } else {
        Store::open_default()?.organize_traces(params.clone())
    };
    let plan = result.map_err(|error| match error.to_string().as_str() {
        "trace_preview_changed" => error.context("预览已失效或范围不同，请用同一范围重新预览"),
        "trace_undo_conflict" => error.context("整理后记录已变动，未覆盖后续修改"),
        "trace_batch_unavailable" => error.context("批次不可用，请用 history 查看可撤销批次"),
        "trace_history_full" => {
            error.context("本次归档将超过 32 批或 8,192 条的上限。请缩小范围或先撤销旧批次")
        }
        _ => error,
    })?;
    // The store returns public counts, tool names and the preview digest.
    // Keep the digest copyable, unlike credential fields in a generic RPC.
    if json {
        output!("{plan}");
        return Ok(());
    }
    display(&params, &plan)
}

fn scope(row: &Value) -> String {
    let id = cell(&row["scopeId"]);
    match row["scopeType"].as_str() {
        Some("project") if id.is_empty() => "全部项目".into(),
        Some("agent") if id.is_empty() => "全部 Agent".into(),
        Some("project") => format!("项目 {id}"),
        Some("agent") => format!("Agent {id}"),
        _ => "全部项目和 Agent".into(),
    }
}

fn display(params: &Value, plan: &Value) -> Result<()> {
    let action = params["action"].as_str().unwrap_or_default();
    if action == "undo" {
        output!(
            "已撤销批次 {}，恢复 {} 条记录",
            cell(&params["batchId"]),
            plan["archived"]
        );
        return Ok(());
    }
    if action == "history" {
        let history = plan["history"].as_array().context("整理历史格式错误")?;
        if history.is_empty() {
            output!("暂无可撤销批次");
        } else {
            for row in history {
                output!(
                    "{}  ·  {}  ·  {} 条  ·  {}",
                    cell(&row["createdAt"]),
                    scope(row),
                    row["archived"],
                    cell(&row["batchId"])
                );
            }
            output!("回看批次请运行 worldbase memory organize inspect --batch-id <ID>");
            output!("撤销批次请运行 worldbase memory organize undo --batch-id <ID>");
        }
        return Ok(());
    }
    let preview = action == "preview";
    let groups = plan["groups"].as_array().context("整理分组格式错误")?;
    let archived = plan["archived"].as_u64().context("缺少归档数量")?;
    if action == "inspect" {
        output!(
            "归档详情  ·  批次 {}  ·  当前 {} 条",
            cell(&params["batchId"]),
            plan["scanned"]
        );
        if plan["protected"] != 0 {
            output!("其中 {} 条受保护，未展示详情", plan["protected"]);
        }
        if archived == 0 {
            return Ok(());
        }
    } else {
        output!(
            "{}  ·  {}  ·  常用执行链路 {} 条，保护 {} 条",
            if preview {
                "预览，未写入"
            } else {
                "整理结果"
            },
            scope(params),
            plan["scanned"],
            plan["protected"]
        );
    }
    if archived == 0 {
        output!("没有需要归档的记录");
        return Ok(());
    }
    output!(
        "{} {archived} 条 → {} 组证据，其中重复 {} 条",
        if preview { "将归档" } else { "已归档" },
        groups.len(),
        plan["duplicates"]
    );
    output!("仅合并同范围、同记录类型且工具顺序相同的证据。归档后退出长期记忆和检索，工具顺序本身不能证明验证成功。");
    for group in groups {
        let sequence = group["sequence"]
            .as_array()
            .context("缺少工具顺序")?
            .iter()
            .map(cell)
            .collect::<Vec<_>>()
            .join(" → ");
        let kind = if group["format"] == "recent" {
            "近期高频"
        } else {
            "会话记录"
        };
        output!("  {}  ·  {kind}  ·  {sequence}", scope(group));
        output!(
            "    {} 条记录  ·  {} 次观察  ·  {} 个来源  ·  {} 个相似组另存",
            group["count"],
            group["observations"],
            group["sources"],
            group["similar"]
        );
    }
    if preview {
        output!("预览摘要  {}", cell(&plan["token"]));
        output!("确认后运行 worldbase memory organize apply --token <预览摘要>，保留本次的数据目录和范围参数。");
    } else if action == "apply" {
        output!("本次批次  {}", cell(&plan["history"][0]["batchId"]));
        output!("可用 worldbase memory organize history 查看批次，再用 inspect --batch-id <ID> 回看或 undo --batch-id <ID> 撤销。");
    } else {
        output!("撤销本批次请运行 worldbase memory organize undo --batch-id <ID>");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{capabilities, Cli, Commands};
    use clap::Parser;
    use serde_json::{json, Value};

    fn params(args: &[&str]) -> Result<Value, clap::Error> {
        let cli = Cli::try_parse_from(
            ["worldbase", "memory", "organize"]
                .into_iter()
                .chain(args.iter().copied())
                .chain(["--json"]),
        )?;
        assert!(cli.chat.options == Default::default());
        let Some(Commands::Resources(capabilities::Command::Memory {
            filter: None,
            command: Some(super::Command::Organize { action }),
            json: true,
        })) = cli.command
        else {
            panic!("missing organize action or JSON flag")
        };
        Ok(action.params())
    }

    #[test]
    fn scopes_and_confirmation_map_to_exact_store_params() {
        assert_eq!(params(&["preview"]).unwrap(), json!({"action":"preview"}));
        assert_eq!(
            params(&["preview", "--agent"]).unwrap(),
            json!({"action":"preview","scopeType":"agent"})
        );
        assert_eq!(
            params(&["preview", "--project", "demo"]).unwrap(),
            json!({"action":"preview","scopeType":"project","scopeId":"demo"})
        );
        assert_eq!(
            params(&["apply", "--agent", "a", "--token", "digest"]).unwrap(),
            json!({"action":"apply","scopeType":"agent","scopeId":"a","token":"digest"})
        );
        assert_eq!(params(&["history"]).unwrap(), json!({"action":"history"}));
        assert_eq!(
            params(&["inspect", "--batch-id", "b"]).unwrap(),
            json!({"action":"inspect","batchId":"b"})
        );
        assert_eq!(
            params(&["undo", "--batch-id", "b"]).unwrap(),
            json!({"action":"undo","batchId":"b"})
        );
    }

    #[test]
    fn reject_mixed_scopes_and_missing_confirmation_before_opening_store() {
        for args in [
            &["preview", "--project", "--agent"][..],
            &["preview", "--project", "  "],
            &["apply"],
            &["apply", "--token", ""],
            &["inspect"],
            &["undo"],
            &["undo", "--batch-id", ""],
            &["history", "--agent"],
        ] {
            assert!(params(args).is_err(), "{args:?}");
        }
    }

    #[test]
    fn original_search_accepts_help_and_escaped_subcommand_names() {
        for (args, word) in [
            (&["help", "--json"][..], "help"),
            (&["--json", "--", "organize"], "organize"),
        ] {
            let cli = Cli::try_parse_from(
                ["worldbase", "memory"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
            .unwrap();
            assert!(cli.chat.options == Default::default());
            assert!(matches!(cli.command,
                Some(Commands::Resources(capabilities::Command::Memory { filter: Some(filter), command: None, json: true }))
                if filter == word
            ));
        }
    }
}
