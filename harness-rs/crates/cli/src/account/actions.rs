//! Only typed, native account operations. The terminal never acts as a
//! generic authenticated HTTP proxy or offers access to local host tools.
use super::*;

#[derive(Subcommand)]
pub enum Action {
    /// 当前账号、设备、群、邀请和待审核申请
    Directory,
    /// 查看设备和在线状态
    Devices,
    /// 修改当前账号的用户名，保留各台设备的名称
    Rename { name: String },
    /// 查看账号模型目录及套餐信息，不更改本机模型
    Models,
    /// 查看账号用量
    Usage,
    /// 查看账号同步的显示偏好
    Preferences,
    /// 生成一次性配对码，在另一端用 login --pair-stdin 提交
    PairCode,
    /// 查看设备、网页和入群申请
    Requests,
    /// 核对申请并批准。仅在交互终端可用
    Approve { id: String },
    /// 拒绝指定申请
    Deny { id: String },
    /// 停止向手机共享任务
    Unshare { peer_id: String },
    /// 解绑同一账号下的另一台设备
    Revoke { peer_id: String },
    /// 退出所有网页登录
    SignOutWeb,
    /// 查看官方群、成员、角色和可用建群名额
    Groups,
    /// 创建一个官方在线群
    Create { name: String },
    /// 生成需要群主审核的入群链接
    Invite {
        group_id: String,
        #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u32).range(1..=24))]
        max_uses: u32,
        #[arg(long, default_value_t = 3600, value_parser = clap::value_parser!(u32).range(60..=604800))]
        seconds: u32,
    },
    /// 撤销群邀请
    RevokeInvite { group_id: String, link_id: String },
    /// 从管道读取官方入群链接或邀请码并申请加入
    Join,
    /// 同步并显示最近的群消息
    Messages {
        group_id: String,
        #[arg(long, default_value_t = 20, value_parser = clap::value_parser!(u32).range(1..=500))]
        limit: u32,
    },
    /// 发送群消息
    Send {
        group_id: String,
        #[arg(required = true, num_args=1..)]
        text: Vec<String>,
    },
    /// 将指定账号移出群组
    RemoveMember {
        group_id: String,
        account_id: String,
    },
    /// 退出群组
    Leave { group_id: String },
    /// 解散自己创建的群组
    Disband { group_id: String },
}

const PREFIX: &str = "https://worldbase.world/account#group=";

fn group_code(value: &str) -> Result<String> {
    normalized_code(value.strip_prefix(PREFIX).unwrap_or(value))
}

fn item<'a>(rows: &'a Value, key: &str, id: &str) -> Result<&'a Value> {
    rows.as_array()
        .into_iter()
        .flatten()
        .find(|r| r[key] == id)
        .context("未找到目标，请重新运行 worldbase connect 查看当前列表")
}

fn field(row: &Value, key: &str) -> String {
    display(row[key].as_str().unwrap_or("-"))
}

fn decision(dir: &Value, id: &str, approved: bool) -> Result<Value> {
    let row = item(&dir["requests"], "id", id)?;
    let browser = row["kind"] == "browser";
    ensure!(
        browser == (row["purpose"] == "web"),
        "申请类型与设备类型不匹配"
    );
    if approved {
        let detail = match row["purpose"].as_str() {
            Some("device") => "将此设备绑定到当前账号".into(),
            Some("web") => "允许此浏览器登录你的账号".into(),
            Some("host") => "建立跨账号主机连接".into(),
            Some("group") => {
                let group = item(
                    &dir["officialGroups"],
                    "groupId",
                    row["groupId"].as_str().context("缺少群标识")?,
                )?;
                ensure!(
                    group["role"] == "owner"
                        && row["accountId"].is_string()
                        && row["accountId"] != dir["account"]["id"],
                    "无权批准此申请"
                );
                format!("允许加入群组 {}", field(group, "name"))
            }
            _ => bail!("未知申请类型"),
        };
        confirm(&format!(
            "{detail}\n设备 {} · 账号 {} {}\n请核对安全码 {}",
            field(row, "name"),
            field(row, "accountName"),
            field(row, "accountId"),
            field(row, "safetyCode")
        ))?;
    }
    Ok(
        json!({"op":"decide","linkId":id,"approved":approved,"browser":browser,"safetyCode":row["safetyCode"]}),
    )
}

pub async fn execute(action: Action, client: &Connect, space: &Value, json: bool) -> Result<()> {
    use Action::*;
    let request = |mut data: Value| {
        data["spaceId"] = space.clone();
        call(client, data)
    };
    let directory = || request(json!({"op":"directory"}));
    if matches!(
        action,
        Directory
            | Devices
            | Create { .. }
            | Messages { .. }
            | Send { .. }
            | Leave { .. }
            | Disband { .. }
    ) {
        client
            .wait_for_roster(space.as_str().context("无账号空间")?)
            .await?;
    }
    let value = match &action {
        Directory => directory().await?,
        Devices => directory().await?["devices"].take(),
        Rename { name } => {
            let dir = directory().await?;
            request(json!({"op":"renameAccount","name":name,"previousName":dir["account"]["name"]}))
                .await?
        }
        Models => request(json!({"op":"models"})).await?,
        Usage => request(json!({"op":"usage"})).await?,
        Preferences => request(json!({"op":"preferences"})).await?,
        PairCode => request(json!({"op":"link","purpose":"device"})).await?,
        Requests => directory().await?["requests"].take(),
        Approve { id } | Deny { id } => {
            let dir = directory().await?;
            request(decision(&dir, id, matches!(action, Approve { .. }))?).await?
        }
        SignOutWeb => {
            confirm("退出当前账号所有网页登录？")?;
            request(json!({"op":"signOutWeb"})).await?
        }
        Unshare { peer_id } => request(json!({"op":"unshare","peerId":peer_id})).await?,
        Revoke { peer_id } => {
            let dir = directory().await?;
            let peer = item(&dir["devices"], "id", peer_id)?;
            ensure!(
                peer["accountId"] == dir["account"]["id"] && peer["id"] != dir["device"]["id"],
                "请指定当前账号下的另一台设备"
            );
            confirm(&format!(
                "解绑设备 {}，安全码 {}。",
                field(peer, "name"),
                field(peer, "safetyCode")
            ))?;
            request(json!({"op":"revoke","peerId":peer_id})).await?
        }
        Groups => {
            let dir = directory().await?;
            json!({"quota":dir["groupQuota"],"groups":dir["officialGroups"],"invites":dir["groupInvites"]})
        }
        Create { name } => {
            let group =
                request(json!({"op":"groups","action":"create","args":[{"name":name}]})).await?;
            json!({"groupId":group["id"],"name":group["name"],"refreshRequired":group["refreshRequired"]==true})
        }
        Join => {
            request(json!({"op":"claim","purpose":"group","code":group_code(&code_stdin()?)?}))
                .await?
        }
        Invite {
            group_id,
            max_uses,
            seconds,
        } => {
            let mut link = request(json!({"op":"link","purpose":"group","groupId":group_id,
                "approvalRequired":true,"maxUses":max_uses,"seconds":seconds}))
            .await?;
            let code = link["code"].as_str().context("未获得群邀请码")?;
            group_code(code)?;
            link["url"] = json!(format!("{PREFIX}{code}"));
            link
        }
        RevokeInvite { group_id, link_id } => {
            request(json!({"op":"revokeGroupLink","groupId":group_id,"linkId":link_id})).await?
        }
        Messages { group_id, limit } => {
            let group = request(json!({"op":"groups","action":"sync","args":[group_id]})).await?;
            let messages = group["messages"].as_array().context("未找到聊天记录")?;
            json!(&messages[messages.len().saturating_sub(*limit as usize)..])
        }
        Send { group_id, text } => {
            let result = request(
                json!({"op":"groups","action":"sendMessage","args":[group_id,text.join(" ")]}),
            )
            .await?;
            json!({"messageId": result["messageId"],"deliveryErrors":result["deliveryErrors"]})
        }
        RemoveMember {
            group_id,
            account_id,
        } => {
            let dir = directory().await?;
            let group = item(&dir["officialGroups"], "groupId", group_id)?;
            let member = item(&group["members"], "accountId", account_id)?;
            ensure!(
                group["role"] == "owner"
                    && member["role"] == "member"
                    && member["accountId"] != dir["account"]["id"],
                "无权移除此成员"
            );
            confirm(&format!(
                "将 {} ({}) 移出群组 {}。",
                field(member, "accountName"),
                field(member, "accountId"),
                field(group, "name")
            ))?;
            request(json!({"op":"removeMember","groupId":group_id,"accountId":account_id})).await?
        }
        Leave { group_id } | Disband { group_id } => {
            let dir = directory().await?;
            let group = item(&dir["officialGroups"], "groupId", group_id)?;
            let delete = matches!(action, Disband { .. });
            ensure!(
                (group["role"] == "owner") == delete,
                "群主只能解散群，其他成员只能退群"
            );
            let name = if delete { "解散" } else { "退出" };
            confirm(&format!(
                "{name}群组 {} ({})。",
                field(group, "name"),
                field(group, "groupId")
            ))?;
            request(json!({"op":"groups","action":if delete {"delete"} else {"leave"},"args":[group_id]})).await?
        }
    };
    if json || !io::stdout().is_terminal() || !print_list(&action, &value) {
        println!("{}", serde_json::to_string_pretty(&value)?);
    }
    Ok(())
}

fn print_list(action: &Action, value: &Value) -> bool {
    use Action::*;
    let rows = |list: &Value| list.as_array().map_or(0, Vec::len);
    match action {
        Rename { .. } => println!("用户名已更新为「{}」。", field(value, "name")),
        Directory => {
            println!("WorldBase · {}", label(value));
            println!(
                "  设备 {}    在线群 {}    待审核 {}",
                rows(&value["devices"]),
                rows(&value["officialGroups"]),
                rows(&value["requests"])
            );
            println!(
                "  worldbase connect devices / groups / requests
  worldbase connect --help 查看全部操作"
            );
        }
        Devices => {
            for row in value.as_array().into_iter().flatten() {
                let state = if row["online"] == true {
                    "在线"
                } else {
                    "离线"
                };
                println!(
                    "  {state}  {}  {}  {}",
                    field(row, "name"),
                    field(row, "id"),
                    field(row, "safetyCode")
                );
            }
        }
        Groups => {
            if value["quota"].is_object() {
                println!(
                    "已创建 {}/{} 个官方群",
                    value["quota"]["used"], value["quota"]["limit"]
                );
            }
            for group in value["groups"].as_array().into_iter().flatten() {
                let role = if group["role"] == "owner" {
                    "群主"
                } else {
                    "成员"
                };
                println!(
                    "  {}  {role} · {} 人  {}",
                    field(group, "name"),
                    rows(&group["members"]),
                    field(group, "groupId")
                );
            }
            println!("使用 --json 查看群成员和邀请详情。");
        }
        Messages { .. } => {
            if rows(value) == 0 {
                println!("暂无消息");
            }
            for m in value.as_array().into_iter().flatten() {
                let text = m["content"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .filter(|c| !c.is_control() || *c == '\n')
                    .collect::<String>();
                println!(
                    "{}  {}\n{}",
                    field(m, "createdAt"),
                    field(m, "senderName"),
                    text
                );
            }
        }
        _ => return false,
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_claim_official_invite_links() {
        assert_eq!(
            group_code("https://worldbase.world/account#group=abC0-1234-5678-90Ab-cDef").unwrap(),
            "ABC01234567890ABCDEF"
        );
        assert!(group_code("https://example.test/#group=abC0-1234-5678-90Ab-cDef").is_err());
        assert!(group_code("ABCD-123").is_err());
    }

    #[test]
    fn decisions_require_fresh_matching_requests() {
        let dir = json!({"requests":[{"id":"abc","kind":"browser","purpose":"device","safetyCode":"old"}]});
        assert!(decision(&dir, "abc", true).is_err());
        assert!(decision(&dir, "missing", true).is_err());
    }
}
