use super::*;
use worldbase_lan::channel::{task_link, PeerLink};

impl Space {
    /// Unlike presence, this map includes offline members. Removing one
    /// device from a group must not affect its other groups or task grants.
    fn reconcile_members(&self, group_id: &str, members: &[String]) -> GroupResult<()> {
        let shared = &self.groups.shared;
        let me = self.groups.instance_id();
        let Some(mut group) = shared.stored_group(group_id) else {
            return Ok(());
        };
        let departed = group
            .members
            .iter()
            .filter(|m| m.peer_id != me && !members.contains(&m.peer_id))
            .map(|m| m.peer_id.clone())
            .collect::<Vec<_>>();
        if departed.is_empty() {
            return Ok(());
        }
        group.members.retain(|m| !departed.contains(&m.peer_id));
        if group.owner_peer_id == me {
            let now = crate::text::now_iso();
            for peer in &departed {
                group.note_removal(peer, &now);
            }
        }
        shared.persist(&group)?;
        shared.emit("members-changed", Some(group_id));
        Ok(())
    }

    pub(super) async fn transport(&self, method: &str, value: Value) -> GroupResult<Value> {
        self.channel
            .dispatch(method, value)
            .await
            .ok_or_else(invalid)?
            .map_err(|e| GroupError::unavailable(e.to_string()))
    }

    async fn directory(&self) -> GroupResult<Value> {
        let mut data = {
            let _guard = self.group_lock.lock().await;
            self.account_directory().await?
        };
        let status = self.transport("lan.channel.relayStatus", json!({})).await?;
        let connected = status["connected"] == true;
        let peers = self.channel.peers();
        let grants = data["grants"].as_array().cloned().unwrap_or_default();
        let trusts = data["trusts"].as_array().cloned().unwrap_or_default();
        let me = self.groups.instance_id();
        let account = self.local()?["account"]["id"].clone();
        for row in data["devices"].as_array_mut().into_iter().flatten() {
            let peer = id(row, "id")?.to_owned();
            row["peerId"] = json!(peer);
            row["online"] = json!(
                connected
                    && (peer == self.groups.instance_id()
                        || peers.iter().any(|p| p.link == PeerLink::Secure
                            && p.peer.instance_id == peer
                            && p.safety_code.as_deref() == row["safetyCode"].as_str()))
            );
            let pair = |g: &&Value| {
                (g["phone"] == peer && g["host"] == me) || (g["host"] == peer && g["phone"] == me)
            };
            row["grant"] = grants.iter().find(pair).cloned().unwrap_or_default();
            if row["accountId"] == account {
                row["trust"] = trusts.iter().find(pair).cloned().unwrap_or_default();
                if row["trust"]["host"] == me && row["trust"]["phone"] == peer {
                    row["trust"]["shareChats"] = json!(self.api.phones.shares_chats(
                        &self.channel,
                        &peer,
                        &row["trust"]["version"],
                    ));
                }
            }
        }
        data["connected"] = json!(connected);
        data["spaceId"] = json!(self.key);
        if data["device"]["kind"] == "desktop" {
            data["activeGrant"] = self
                .transport("lan.channel.taskAccess", json!({"op":"status"}))
                .await?;
            let active = data["activeGrant"].clone();
            for row in data["devices"].as_array_mut().into_iter().flatten() {
                if row["grant"].is_object()
                    && row["id"] == active["peerId"]
                    && row["grant"]["version"] == active["version"]
                {
                    row["grant"]["shareChats"] = json!(active["shareChats"] == true);
                }
            }
        }
        Ok(data)
    }

    async fn grant(&self, input: &Value) -> GroupResult<Value> {
        let _guard = self.api.phones.guard.lock().await;
        let peer = id(input, "peerId")?;
        let code = field(input, "safetyCode")?;
        self.verified_peer(peer, code).await?;
        let grant=self.api.post("/v1/grants",&json!({
            "phone":peer,"safetyCode":code,"seconds":3600,"control":input["control"]==true,
            "team":input["shareTeam"]==true,"rooms":input["shareRooms"]==true,"project":input["project"],
        })).await?;
        // Temporary consent for the same device explicitly replaces a trust.
        // The server atomically releases a prior controller, without deleting
        // any other phone's standing approval.
        let local = async {
            if grant["phone"] != peer || grant["host"] != self.groups.instance_id()
                || grant["project"] != input["project"]
                || grant["control"] != (input["control"] == true) {
                return Err(invalid());
            }
            self.clear_phone(peer).await?;
            self.transport("lan.channel.taskAccess", json!({
                "op":"grant","peerId":peer,"safetyCode":code,"control":grant["control"],
                "shareChats":input["shareChats"] == true,
                "shareRooms":grant["shareRooms"],"shareTeam":grant["shareTeam"],
                "project":grant["project"],"version":grant["version"],"expiresAt":grant["expiresAt"],
            })).await
        }.await;
        if local.is_err() {
            let _ = self.api.delete(&format!("/v1/grants/{peer}")).await;
        }
        local
    }

    async fn task(&self, input: &Value) -> GroupResult<Value> {
        let peer = id(input, "peerId")?;
        let code = field(input, "safetyCode")?;
        let version = id(input, "version")?;
        let request = &input["request"];
        // The host is the single online enforcement point. It validates the
        // exact grant version inside mTLS against both D1 and its local grant.
        // No second directory round-trip from the phone on every task read.
        let result = task_link::request(
            self.channel.as_ref(),
            &json!({"peerId":peer,
            "safetyCode":code,"version":version,"request":request}),
        )
        .await
        .map_err(GroupError::unavailable);
        if request["op"] == "disconnect" || result.is_err() {
            self.channel.release_task_tunnel(peer, Some(version));
        }
        result
    }

    async fn deliver_invitation(&self, group: &str, peer: &str) -> GroupResult<Value> {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while !self.channel.allows_group(peer, group) {
                tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            }
        })
        .await;
        if !self.channel.allows_group(peer, group) {
            return Ok(json!({"invited":0,"errors":["对方不在线，待设备上线后请重新发送邀请。"]}));
        }
        self.groups.dispatch("invite", json!([group, [peer]])).await
    }
    async fn group_action(&self, input: &Value) -> GroupResult<Value> {
        let action = field(input, "action")?;
        let args = input["args"].as_array().cloned().unwrap_or_default();
        let first = args.first().and_then(Value::as_str);
        let _guard = self.group_lock.lock().await;
        let memberships = self
            .channel
            .account_memberships()
            .ok_or_else(|| GroupError::unavailable("账号通道尚未连接，未发送操作。"))?;
        if action == "sidebar" {
            return Ok(self.sidebar_groups(&memberships, first));
        }
        if !self.matches_roster(&memberships)
            || (!self.official() && matches!(action, "create" | "state"))
        {
            self.account_directory().await?;
        }
        let official = self.official();
        let denied = || GroupError::forbidden("此设备已不在该群，请刷新群列表。");
        if !matches!(
            action,
            "create" | "state" | "acceptInvitation" | "declineInvitation"
        ) && !(action == "setViewedGroup" && first.is_none())
        {
            let group = first.ok_or_else(invalid)?;
            let members = memberships.get(group).ok_or_else(denied)?;
            if official {
                self.group_scope(group).ok_or_else(denied)?;
            } else {
                self.reconcile_members(group, members)?;
            }
        }
        match action {
            "state" => {
                if !official {
                    for group in self.groups.shared.list_groups() {
                        if let Some(members) = memberships.get(&group.id) {
                            self.reconcile_members(&group.id, members)?;
                        } else {
                            self.groups
                                .shared
                                .archive_and_forget(&group.id, "group-left");
                        }
                    }
                }
                let mut view = self.groups.state().await?;
                view["reactionEmoji"] = json!(crate::REACTION_EMOJI);
                view["relay"] = json!({"connected":true,"configured":true});
                view["spaceId"] = json!(self.key);
                if let Some(groups) = view["groups"].as_array_mut() {
                    groups.retain(|g| {
                        g["id"].as_str().is_some_and(|id| {
                            memberships.contains_key(id)
                                && (!official || self.group_scope(id).is_some())
                        })
                    });
                }
                if let Some(inbox) = view["inbox"].as_array_mut() {
                    inbox.retain(|i| {
                        !official && {
                            i["groupId"]
                                .as_str()
                                .is_some_and(|id| memberships.contains_key(id))
                        }
                    });
                    for item in inbox.iter_mut().filter_map(Value::as_object_mut) {
                        item.remove("inviteToken");
                    }
                }
                Ok(view)
            }
            "create" => {
                let name = field(args.first().ok_or_else(invalid)?, "name")?;
                if official {
                    return self.create_official(name).await;
                }
                let group = self
                    .groups
                    .dispatch("create", json!([{"name":name,"joinPolicy":"invite-only"}]))
                    .await?;
                let group_id = id(&group, "id")?;
                let registration = self
                    .api
                    .post("/v1/groups", &json!({"groupId":group_id}))
                    .await;
                if let Err(error) = registration {
                    if error.code != crate::code::UNAVAILABLE {
                        let _ = self.groups.dispatch("delete", json!([group_id])).await;
                    }
                    return Err(error);
                }
                let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    while !self
                        .channel
                        .account_memberships()
                        .is_some_and(|m| m.contains_key(group_id))
                    {
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                })
                .await;
                Ok(group)
            }
            "leave" | "delete" => {
                let group = first
                    .filter(|id| worldbase_lan::channel::identity::is_valid_instance_id(id))
                    .ok_or_else(invalid)?;
                // Account groups have one membership across devices. Only
                // legacy groups accept an implicit device-level departure.
                let (owner, target) = if official {
                    let scope = self.group_scope(group).ok_or_else(denied)?;
                    let account = id(&self.local()?["account"], "id")?.to_owned();
                    if !scope.accounts.contains(&account) {
                        return Err(denied());
                    }
                    (scope.owner, account)
                } else {
                    let device = self.groups.instance_id();
                    let group = self.groups.shared.stored_group(group).ok_or_else(invalid)?;
                    (group.owner_peer_id == device, device.to_owned())
                };
                if owner != (action == "delete") {
                    return Err(invalid());
                }
                self.api
                    .delete(&format!("/v1/groups/{group}/members/{target}"))
                    .await?;
                self.groups
                    .shared
                    .archive_and_forget(group, if owner { "group-deleted" } else { "group-left" });
                self.groups.shared.with_state(|s| {
                    if let Some(scopes) = s.account_groups.as_mut() {
                        scopes.remove(group);
                    }
                });
                Ok(json!(true))
            }
            "declineInvitation" | "acceptInvitation" if !official => {
                let view = self.groups.state().await?;
                let item = view["inbox"]
                    .as_array()
                    .and_then(|a| a.iter().find(|r| r["id"].as_str() == first))
                    .ok_or_else(invalid)?;
                let group = id(item, "groupId")?;
                if !memberships.contains_key(group)
                    || item["direction"] != "incoming"
                    || item["status"] != "pending"
                {
                    return Err(denied());
                }
                if action == "acceptInvitation" {
                    return self.groups.dispatch(action, json!(args)).await;
                }
                let target = self.groups.instance_id();
                self.api
                    .delete(&format!("/v1/groups/{group}/members/{target}"))
                    .await?;
                self.groups.dispatch(action, json!(args)).await?;
                Ok(json!(true))
            }
            "getGroup" | "setViewedGroup" | "sendMessage" | "markMessagesRead"
            | "setMessageReaction" | "readAttachment" | "sync" => {
                self.groups.dispatch(action, json!(args)).await
            }
            _ => Err(invalid()),
        }
    }

    pub(super) async fn action(
        &self,
        hub: &Connect,
        op: &str,
        input: &Value,
    ) -> GroupResult<Value> {
        match op {
            "directory" => self.directory().await,
            "renameAccount" => {
                let name = account_name(input, "name")?;
                let previous = account_name(input, "previousName")?;
                let _guard = self.group_lock.lock().await;
                let account = self
                    .api
                    .post(
                        "/v1/account-name",
                        &json!({"name":name, "previousName":previous}),
                    )
                    .await?;
                self.remember_account_name(&account)?;
                Ok(self.binding()?["account"].clone())
            }
            "preferences" => self.api.get("/v1/preferences").await,
            "savePreferences" => {
                let preferences = sync_preferences(&input["preferences"])?;
                self.api.post("/v1/preferences", &preferences).await
            }
            "models" => self.api.get("/v1/models").await,
            "vault" => self.vault(input).await,
            "usage" => self.api.get("/v1/usage").await,
            "signOutWeb" => {
                self.api.browser.revoke(None);
                self.api.delete("/v1/web-sessions").await
            }
            "webControl" if hub.desktop => {
                let _guard = self.access_lock.lock().await;
                self.api
                    .browser
                    .decide(&self.api, self.groups.instance_id(), input)
                    .await
            }
            "saveProfile" => self.api.save_profile(&input["profile"]).await,
            "link" => self.make_link(input).await,
            "claim" => self.claim_link(input).await,
            "revokeGroupLink" => self.revoke_group_link(input).await,
            "decide" => {
                let link = id(input, "linkId")?;
                let mut result = self
                    .api
                    .post(
                        &format!("/v1/links/{link}/decision"),
                        &json!({
                            "approved":input["approved"].as_bool().ok_or_else(invalid)?,
                            "browser":input["browser"] == true,
                            "safetyCode":field(input,"safetyCode")?,
                        }),
                    )
                    .await?;
                if result["approved"] == true && result["purpose"] == "group" {
                    if result["accountMembership"] == true {
                        let _guard = self.group_lock.lock().await;
                        let _ = self.account_directory().await;
                    } else {
                        result["delivery"] = self
                            .deliver_invitation(id(&result, "groupId")?, id(&result, "peerId")?)
                            .await?;
                    }
                }
                Ok(result)
            }
            "invite" if !self.official() => {
                self.deliver_invitation(id(input, "groupId")?, id(input, "peerId")?)
                    .await
            }
            "removeMember" => {
                let group = id(input, "groupId")?;
                let _guard = self.group_lock.lock().await;
                if !self.official() {
                    self.account_directory().await?;
                }
                let peer = if let Some(scope) = self.group_scope(group) {
                    let account = if input.get("accountId").is_some() {
                        id(input, "accountId")?.to_owned()
                    } else {
                        scope
                            .devices
                            .get(id(input, "peerId")?)
                            .cloned()
                            .ok_or_else(invalid)?
                    };
                    if !scope.owner
                        || !scope.accounts.contains(&account)
                        || self.local()?["account"]["id"] == account
                    {
                        return Err(invalid());
                    }
                    let result = self
                        .api
                        .delete(&format!("/v1/groups/{group}/members/{account}"))
                        .await?;
                    let _ = self.account_directory().await;
                    return Ok(result);
                } else {
                    id(input, "peerId")?
                };
                if peer == self.groups.instance_id()
                    || self.local()?["account"]["id"] == peer
                    || self.official()
                {
                    return Err(invalid());
                }
                let result = self
                    .api
                    .delete(&format!("/v1/groups/{group}/members/{peer}"))
                    .await?;
                if let Some(mut members) = self
                    .channel
                    .account_memberships()
                    .and_then(|mut m| m.remove(group))
                {
                    members.retain(|id| id != peer);
                    self.reconcile_members(group, &members)?;
                }
                Ok(result)
            }
            "groups" => self.group_action(input).await,
            "projects" if hub.desktop => {
                let rows = hub
                    .host
                    .request(task_link::HOST_LIST, json!({}))
                    .await
                    .map_err(|_| offline())?;
                Ok(Value::Array(rows.as_array().into_iter().flatten()
                    .filter(|r|r["kind"]=="project").filter_map(|r|{
                        Some(json!({"project":task_link::project_scope(r["id"].as_str()?),"title":r["title"]}))
                    }).collect()))
            }
            "grant" if hub.desktop => self.grant(input).await,
            "trustPhone" if hub.desktop => self.trust_phone(input).await,
            "openTrustedSession" if !hub.desktop => self.open_trusted_session(input).await,
            "task" if !hub.desktop => self.task(input).await,
            "releaseTask" => {
                self.channel
                    .release_task_tunnel(id(input, "peerId")?, Some(id(input, "version")?));
                Ok(Value::Null)
            }
            "unshare" => {
                let _guard = self.api.phones.guard.lock().await;
                let other = id(input, "peerId")?;
                let local = if hub.desktop {
                    self.clear_phone(other).await
                } else {
                    self.channel.release_task_tunnel(other, None);
                    Ok(())
                };
                // A read-only or damaged local profile must never prevent
                // revocation in the account service.
                let result = self.api.delete(&format!("/v1/grants/{other}")).await?;
                local?;
                Ok(result)
            }
            "revoke" => {
                let peer = id(input, "peerId")?;
                if peer == self.groups.instance_id() {
                    return Err(invalid());
                }
                let _guard = self.api.phones.guard.lock().await;
                let local = if hub.desktop {
                    self.clear_phone(peer).await
                } else {
                    Ok(())
                };
                let result = self.api.delete(&format!("/v1/bindings/{peer}")).await?;
                local?;
                Ok(result)
            }
            _ => Err(invalid()),
        }
    }
}

// Never forward a settings dump. A device can sync only these two visual
// preferences. Local secrets, paths, tools and grants stay on that device.
pub(super) fn sync_preferences(input: &Value) -> GroupResult<Value> {
    if !input.as_object().is_some_and(|obj| obj.len() == 3) {
        return Err(invalid());
    }
    let revision = input["revision"]
        .as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or_else(invalid)?;
    let theme = match input["theme"].as_str() {
        Some(theme @ ("system" | "light" | "dark")) => theme,
        _ => return Err(invalid()),
    };
    let font = input["chatFontSize"]
        .as_u64()
        .filter(|n| (12..=24).contains(n))
        .ok_or_else(invalid)?;
    Ok(json!({"revision":revision, "theme":theme, "chatFontSize":font}))
}
