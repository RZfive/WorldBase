//! The account directory owns the roster. Existing message files stay local;
//! a new device starts with an empty history and syncs only through the
//! authenticated peer channel. No account credentials reach a UI or a peer.
use super::*;
use crate::{
    service::{human_row, AccountGroup, Shared},
    text::{new_group_id, sanitize_str},
    types::{defaults, AccessRole, Background, GroupRecord, JoinPolicy, MAX_MEMBERS_PER_GROUP},
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

mod pages;
pub(super) use pages::directory_path;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    Owner,
    Member,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    peer_id: String,
    name: String,
    safety_code: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Person {
    account_id: String,
    account_name: String,
    role: Role,
    devices: Vec<Device>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    group_id: String,
    name: String,
    owner_peer_id: String,
    owner_account_id: String,
    role: Role,
    created_at: i64,
    members: Vec<Person>,
    #[serde(skip_serializing)]
    access_token: String,
}

fn valid_id(value: &str) -> bool {
    worldbase_lan::channel::identity::is_valid_instance_id(value)
}

impl Group {
    fn scope(&self, account: &str, me: &str, safety: &str) -> GroupResult<AccountGroup> {
        let mut accounts = HashSet::new();
        let mut devices = HashMap::new();
        let mut owner = false;
        let mut mine = false;
        if !valid_id(&self.group_id)
            || !valid_id(&self.owner_peer_id)
            || self.access_token.len() != 64
            || !self.access_token.bytes().all(|b| b.is_ascii_hexdigit())
            || self.created_at <= 0
            || self.created_at > now() + 600
            || (self.role == Role::Owner) != (account == self.owner_account_id)
        {
            return Err(invalid());
        }
        for person in &self.members {
            if !valid_id(&person.account_id)
                || !accounts.insert(person.account_id.clone())
                || (person.role == Role::Owner) != (person.account_id == self.owner_account_id)
            {
                return Err(invalid());
            }
            owner |= person.role == Role::Owner;
            for device in &person.devices {
                if !valid_id(&device.peer_id)
                    || devices
                        .insert(device.peer_id.clone(), person.account_id.clone())
                        .is_some()
                    || (device.peer_id == self.owner_peer_id && person.role != Role::Owner)
                {
                    return Err(invalid());
                }
                if device.peer_id == me {
                    mine = person.account_id == account && device.safety_code == safety;
                }
            }
        }
        if !mine || !owner || devices.len() > MAX_MEMBERS_PER_GROUP {
            return Err(invalid());
        }
        let mut fingerprint = Sha256::new();
        fingerprint.update(self.access_token.as_bytes());
        fingerprint.update(serde_json::to_vec(self).map_err(|_| invalid())?);
        Ok(AccountGroup {
            accounts,
            devices,
            owner: self.role == Role::Owner,
            stamp: fingerprint.finalize().into(),
        })
    }

    fn record(&self, prior: Option<GroupRecord>, endpoint: &str) -> GroupResult<GroupRecord> {
        let created = chrono::DateTime::from_timestamp(self.created_at, 0)
            .ok_or_else(invalid)?
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let owner = self
            .members
            .iter()
            .find(|p| p.role == Role::Owner)
            .ok_or_else(invalid)?;
        let mut group = prior.unwrap_or_else(|| GroupRecord {
            hosted: false,
            id: self.group_id.clone(),
            name: format!(
                "{} · {}",
                defaults::GROUP_NAME,
                &self.group_id[self.group_id.len().saturating_sub(5)..]
            ),
            icon: Some(defaults::GROUP_ICON.to_string()),
            description: String::new(),
            owner_peer_id: String::new(),
            owner_name: String::new(),
            access_role: AccessRole::Member,
            join_policy: JoinPolicy::InviteOnly,
            created_at: created.clone(),
            updated_at: created.clone(),
            settings_updated_at: created.clone(),
            members: Vec::new(),
            messages: Vec::new(),
            delegations: Vec::new(),
            access_token: String::new(),
            invite_token: String::new(),
            removed_members: Vec::new(),
        });
        let name = sanitize_str(&self.name, 80);
        if !name.is_empty() {
            group.name = name;
        }
        group.owner_peer_id = self.owner_peer_id.clone();
        group.owner_name = sanitize_str(&owner.account_name, 80);
        group.access_role = if self.role == Role::Owner {
            AccessRole::Owner
        } else {
            AccessRole::Member
        };
        group.join_policy = JoinPolicy::InviteOnly;
        group.hosted = false;
        group.access_token.clone_from(&self.access_token);
        group.invite_token.clear();
        group.removed_members.clear();
        let mut roster = Vec::new();
        for person in &self.members {
            for device in &person.devices {
                let role = if self.owner_peer_id == device.peer_id {
                    AccessRole::Owner
                } else {
                    AccessRole::Member
                };
                let mut row = group.human_of(&device.peer_id).cloned().unwrap_or_else(|| {
                    human_row(
                        &device.peer_id,
                        String::new(),
                        defaults::ROLE.to_owned(),
                        String::new(),
                        Background::DEFAULT,
                        Vec::new(),
                        role,
                        endpoint.to_owned(),
                        &created,
                    )
                });
                row.peer_name = sanitize_str(&device.name, 80);
                row.access_role = role;
                row.base_url = endpoint.to_owned();
                roster.push(row);
            }
        }
        group.members = roster;
        Ok(group)
    }
}

pub(super) fn install(
    shared: &Arc<Shared>,
    data: &mut Value,
    account: &str,
    me: &str,
    safety: &str,
) -> GroupResult<Vec<(String, String)>> {
    let mut waiting = HashSet::new();
    if let Some(entries) = data.get("groupWaitlist") {
        for row in entries.as_array().ok_or_else(invalid)? {
            let group_id = id(row, "groupId")?.to_owned();
            if row["reason"] != "device_capacity" || !waiting.insert(group_id) {
                return Err(invalid());
            }
        }
    }
    let Some(items) = data.get_mut("officialGroups") else {
        // Only an older service may omit this field. Once present, never
        // downgrade a profile to device authority on a partial response.
        return if data["members"].is_array() && shared.with_state(|s| s.account_groups.is_none()) {
            shared.with_state(|s| s.awaiting_directory = false);
            Ok(vec![])
        } else {
            Err(invalid())
        };
    };
    let groups: Vec<Group> = serde_json::from_value(items.take()).map_err(|_| invalid())?;
    let mut scopes = HashMap::new();
    for g in &groups {
        if waiting.contains(&g.group_id) {
            return Err(invalid());
        }
        let scope = g.scope(account, me, safety)?;
        if scopes.insert(g.group_id.clone(), scope).is_some() {
            return Err(invalid());
        }
    }
    // Serialize only the documented public shape, even for unknown fields.
    *items = serde_json::to_value(&groups).map_err(|_| invalid())?;
    // Older adapters use a flat roster. Build it from the same checked
    // snapshot, without sending each device twice over mobile networks.
    let mut flat = Vec::new();
    for group in &groups {
        for member in &group.members {
            for device in &member.devices {
                flat.push(json!({
                    "groupId": group.group_id, "owner": group.owner_peer_id,
                    "accountId": member.account_id, "accountName": member.account_name,
                    "role": member.role, "peerId": device.peer_id,
                    "name": device.name, "safetyCode": device.safety_code
                }));
            }
        }
    }
    data["members"] = Value::Array(flat);
    let endpoint = shared.self_base_url();
    let mut changed = Vec::new();
    let mut fill = Vec::new();
    let departed = shared.with_state(|s| -> GroupResult<_> {
        if s.account_groups.as_ref() == Some(&scopes) && s.account_waitlist == waiting {
            return Ok(vec![]);
        }
        let previous: Vec<String> = match &s.account_groups {
            Some(scopes) => scopes.keys().chain(&s.account_waitlist).cloned().collect(),
            None => s.store.list_groups().into_iter().map(|g| g.id).collect(),
        };
        for g in &groups {
            if s.account_groups.as_ref().and_then(|m| m.get(&g.group_id)) == scopes.get(&g.group_id)
            {
                continue;
            }
            let prior = s.store.get_group(&g.group_id);
            if g.name.trim().is_empty() && g.role == Role::Owner {
                if let Some(old) = prior.as_ref().filter(|old| !old.invite_token.is_empty()) {
                    fill.push((g.group_id.clone(), old.name.clone()));
                }
            }
            let next = g.record(prior.clone(), &endpoint)?;
            if prior.as_ref() != Some(&next) {
                s.store.save_group(&next).map_err(GroupError::io)?;
                changed.push(g.group_id.clone());
            }
        }
        let departed = previous
            .into_iter()
            .filter(|id| !scopes.contains_key(id) && !waiting.contains(id))
            .collect();
        s.unread_mentions.retain(|id| !waiting.contains(id));
        s.account_waitlist = waiting;
        s.account_groups = Some(scopes);
        s.awaiting_directory = false;
        Ok(departed)
    })?;
    for id in departed {
        shared.archive_and_forget(&id, "group-left");
    }
    if !changed.is_empty() {
        shared.wake_group_recovery();
        for id in changed {
            shared.emit("members-changed", Some(&id));
        }
    }
    Ok(fill)
}

impl Space {
    /// This is a local read. A chat notification must never incur a second
    /// directory read, or serialize the whole history into the sidebar.
    pub(super) fn sidebar_groups(
        &self,
        memberships: &HashMap<String, Vec<String>>,
        only: Option<&str>,
    ) -> Value {
        let shared = &self.groups.shared;
        let me = self.groups.instance_id();
        let mentions = shared.with_state(|s| s.unread_mentions.clone());
        let mut rows = Vec::new();
        for id in memberships
            .keys()
            .filter(|id| only.is_none_or(|only| only == *id))
        {
            let Ok(group) = shared.require_group(id) else {
                continue;
            };
            let mentioned = mentions.contains(id);
            let mut unread = 0;
            let mut last = None;
            for m in group.messages.iter().rev() {
                if m.sender_peer_id == me || m.kind == crate::types::MessageKind::System {
                    continue;
                }
                if !m
                    .receipts
                    .iter()
                    .any(|r| r.peer_id == me && r.status == "read")
                {
                    unread += 1;
                }
                if mentioned && last.is_none() && shared.names_this_person(m, &group) {
                    last = Some(
                        json!({"messageId":m.id,"text":m.content.chars().take(160).collect::<String>(),
                        "senderName":m.sender_name,"createdAt":m.created_at}),
                    );
                }
            }
            rows.push(json!({"id":id,"name":group.name,"mentioned":mentioned,
                "unreadCount":unread,"notificationMention":last}));
        }
        Value::Array(rows)
    }

    pub(super) fn official(&self) -> bool {
        self.groups
            .shared
            .with_state(|s| s.account_groups.is_some())
    }

    // Always serialize this read and its installation with create/leave.
    pub(super) async fn account_directory(&self) -> GroupResult<Value> {
        let local = self.local()?;
        let me = self.groups.instance_id();
        let account = id(&local["account"], "id")?;
        let safety = field(&local["device"], "safetyCode")?;
        let mut data = pages::fetch(&self.api, account, me, safety).await?;
        let backfill = install(&self.groups.shared, &mut data, account, me, safety)?;
        self.remember_account_name(&data["account"])?;
        for (group, name) in backfill {
            // Legacy rooms did not store a name at the service. Conditional
            // repair cannot bring back a deleted room or consume quota.
            let _ = self
                .api
                .post(
                    "/v1/groups",
                    &json!({"groupId":group,"name":name,"existingOnly":true}),
                )
                .await;
        }
        Ok(data)
    }

    pub(super) fn matches_roster(&self, memberships: &HashMap<String, Vec<String>>) -> bool {
        self.groups.shared.with_state(|s| {
            let Some(groups) = s.account_groups.as_ref() else {
                return memberships.is_empty();
            };
            groups.len() == memberships.len()
                && groups.iter().all(|(id, g)| {
                    memberships.get(id).is_some_and(|peers| {
                        peers.len() + 1 == g.devices.len()
                            && peers.iter().all(|p| g.devices.contains_key(p))
                    })
                })
        })
    }

    pub(super) async fn restore_changed_groups(&self) {
        // Relay events also include ordinary presence changes. Read D1 only
        // for a new membership map, never once per message or presence ping.
        let _guard = self.group_lock.lock().await;
        if self
            .channel
            .account_memberships()
            .is_some_and(|m| !self.matches_roster(&m))
        {
            let _ = self.account_directory().await;
        }
    }

    pub(super) fn group_scope(&self, group: &str) -> Option<AccountGroup> {
        self.groups
            .shared
            .with_state(|s| s.account_groups.as_ref()?.get(group).cloned())
    }

    pub(super) async fn create_official(&self, name: &str) -> GroupResult<Value> {
        let name = sanitize_str(name, 80);
        if name.is_empty() {
            return Err(invalid());
        }
        let group = new_group_id();
        let result = self
            .api
            .post("/v1/groups", &json!({"groupId":group,"name":name}))
            .await?;
        if result["groupId"] != group {
            return Err(invalid());
        }
        // POST already committed. Never repeat it on a partial refresh.
        let _ = self.account_directory().await;
        self.await_roster(&group).await;
        Ok(self
            .groups
            .shared
            .stored_group(&group)
            .map(|g| g.view())
            .unwrap_or_else(|| json!({"id":group,"name":name,"refreshRequired":true})))
    }

    pub(super) async fn await_roster(&self, group: &str) {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while !self
                .channel
                .account_memberships()
                .is_some_and(|r| r.contains_key(group))
            {
                tokio::time::sleep(std::time::Duration::from_millis(65)).await;
            }
        })
        .await;
    }

    pub(super) async fn make_link(&self, input: &Value) -> GroupResult<Value> {
        let purpose = field(input, "purpose")?;
        let mut data = json!({"purpose":purpose});
        if purpose == "group" {
            data["groupId"] = json!(id(input, "groupId")?);
            if input.get("audience").is_some() {
                data["audience"] = json!(id(input, "audience")?);
            }
            for (key, min, max) in [("seconds", 60, 604800), ("maxUses", 1, 24)] {
                if let Some(n) = input.get(key) {
                    data[key] = json!(n
                        .as_u64()
                        .filter(|v| (min..=max).contains(v))
                        .ok_or_else(invalid)?);
                }
            }
            if let Some(value) = input.get("approvalRequired") {
                data["approvalRequired"] = json!(value.as_bool().ok_or_else(invalid)?);
            }
        } else if purpose != "device" {
            data["audience"] = json!(id(input, "audience")?);
        }
        self.api.post("/v1/links", &data).await
    }

    pub(super) async fn claim_link(&self, input: &Value) -> GroupResult<Value> {
        let mut query = json!({"code":field(input,"code")?});
        if let Some(p) = input.get("purpose") {
            if p != "group" {
                return Err(invalid());
            }
            query["purpose"] = json!("group");
        }
        let result = self.api.post("/v1/links/claim", &query).await?;
        if result["purpose"] == "group" && result["pending"] == false {
            let _guard = self.group_lock.lock().await;
            let _ = self.account_directory().await;
            self.await_roster(id(&result, "groupId")?).await;
        }
        Ok(result)
    }

    pub(super) async fn revoke_group_link(&self, input: &Value) -> GroupResult<Value> {
        let link = id(input, "linkId")?;
        let group = id(input, "groupId")?;
        let _guard = self.group_lock.lock().await;
        let directory = self.account_directory().await?;
        if !directory["groupInvites"].as_array().is_some_and(|list| {
            list.iter()
                .any(|item| item["id"] == link && item["groupId"] == group)
        }) {
            return Err(invalid());
        }
        self.api.delete(&format!("/v1/links/{link}")).await
    }
}
