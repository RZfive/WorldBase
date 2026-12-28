//! Persistent consent belongs to the approving desktop. The account service
//! serializes short leases but cannot manufacture the desktop's decision.
//! No command tickets, bearer credentials or live grants are persisted here.
use super::*;
use serde::{Deserialize, Serialize};
use worldbase_lan::channel::{task_link::project_scope, PeerLink};

const SESSION_SECONDS: i64 = 900;
// A slow local clock can make a fresh server expiry look slightly too far
// away. Always cap the native slot at 15 minutes and recheck D1 per request.
const MAX_CLOCK_SKEW: i64 = 30;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Trust {
    host: String,
    phone: String,
    version: String,
    control: bool,
    share_team: bool,
    share_rooms: bool,
    project: Option<String>,
}

impl Trust {
    fn permits(&self, grant: &Value, at: i64) -> bool {
        let expiry = grant["expiresAt"].as_i64().unwrap_or_default();
        expiry > at
            && expiry <= at + SESSION_SECONDS + MAX_CLOCK_SKEW
            && grant["host"] == self.host
            && grant["phone"] == self.phone
            && grant["trustVersion"] == self.version
            && grant["control"] == self.control
            && grant["shareRooms"] == self.share_rooms
            && grant["shareTeam"] == self.share_team
            && grant["project"] == json!(self.project)
            && grant["version"]
                .as_str()
                .is_some_and(|v| Uuid::parse_str(v).is_ok())
    }
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Consent {
    trust: Trust,
    // Only the native desktop confirmation may add chat history. This is
    // intentionally absent from the cloud directory and old approvals.
    #[serde(default)]
    share_chats: bool,
    account: String,
    host_fingerprint: String,
    phone_fingerprint: String,
}

pub(super) struct PhonePolicy {
    root: PathBuf,
    account: OnceLock<String>,
    // Serializes native installation with changing scope, disconnecting
    // a device and revoking consent. It never waits for a task callback.
    pub(super) guard: Mutex<()>,
}

impl PhonePolicy {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.into(),
            account: OnceLock::new(),
            guard: Mutex::new(()),
        }
    }

    pub fn bind(&self, account: &str) -> GroupResult<()> {
        self.account.set(account.to_owned()).map_err(|_| invalid())
    }

    pub fn account_matches(&self, id: &Value) -> bool {
        self.account.get().is_none_or(|account| id == account)
    }

    fn path(&self, peer: &str) -> PathBuf {
        self.root
            .join(format!("phone-{}.json", project_scope(peer)))
    }

    fn forget(&self, peer: &str) -> GroupResult<()> {
        match std::fs::remove_file(self.path(peer)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(GroupError::io(e)),
        }
    }

    fn approved(&self, channel: &Channel, peer: &str) -> Option<Consent> {
        let bytes = std::fs::read(self.path(peer)).ok()?;
        let record: Consent = serde_json::from_slice(&bytes).ok()?;
        let host = channel.identity();
        (record.trust.phone == peer
            && record.trust.host == host.instance_id
            && self.account.get() == Some(&record.account)
            && record.host_fingerprint == host.fingerprint
            && record.phone_fingerprint == channel.connect_peer_fingerprint(peer)?)
        .then_some(record)
    }

    pub(super) fn shares_chats(&self, channel: &Channel, peer: &str, version: &Value) -> bool {
        self.approved(channel, peer)
            .is_some_and(|r| r.share_chats && r.trust.version == *version)
    }

    pub fn permits(&self, channel: &Channel, peer: &str, grant: &Value) -> bool {
        self.approved(channel, peer)
            .is_some_and(|r| r.trust.permits(grant, now()))
    }

    pub async fn activate(
        &self,
        api: &Api,
        channel: &Channel,
        peer: &str,
        code: &str,
        version: &str,
    ) -> bool {
        let _guard = self.guard.lock().await;
        // Do not spend a directory read on an untrusted inbound peer.
        let Some(record) = self.approved(channel, peer) else {
            return false;
        };
        let trust = &record.trust;
        let Ok(grant) = api.get(&format!("/v1/grants/{peer}")).await else {
            return false;
        };
        if grant["version"] != version
            || !trust.permits(&grant, now())
            || self.approved(channel, peer).as_ref() != Some(&record)
        {
            return false;
        }
        // Concurrent initial reads must not replace the first read's tickets.
        let method = "lan.channel.taskAccess";
        if let Some(Ok(active)) = channel.dispatch(method, json!({"op":"status"})).await {
            if active["peerId"] == peer && active["version"] == version {
                return true;
            }
        }
        let expiry = grant["expiresAt"]
            .as_i64()
            .unwrap_or_default()
            .min(now() + SESSION_SECONDS);
        matches!(
            channel
                .dispatch(
                    method,
                    json!({
                        "op":"grant", "peerId":peer, "safetyCode":code,
                        "version":version, "expiresAt":expiry,
                        "control":trust.control, "shareTeam":trust.share_team,
                        "shareRooms":trust.share_rooms, "project":trust.project,
                        "shareChats":record.share_chats,
                    })
                )
                .await,
            Some(Ok(_))
        )
    }
}

impl Space {
    /// Pin the actual mTLS certificate before accepting either a temporary
    /// grant or a remembered phone. A directory name alone never suffices.
    pub(super) async fn verified_peer(&self, peer: &str, code: &str) -> GroupResult<String> {
        if !self.channel.peers().iter().any(|p| {
            p.peer.instance_id == peer
                && p.link == PeerLink::Secure
                && p.safety_code.as_deref() == Some(code)
        }) {
            return Err(GroupError::forbidden("设备未连接，请重新核对安全码。"));
        }
        let check = self
            .channel
            .send(crate::PeerRequest::get(
                peer,
                "",
                "/api/online-groups/connect/verify",
            ))
            .await
            .map_err(|e| GroupError::unavailable(e.to_string()))?;
        let fingerprint = self
            .channel
            .connect_peer_fingerprint(peer)
            .ok_or_else(invalid)?;
        if check.status != 200
            || safety_code(&fingerprint) != code
            || !self
                .channel
                .known(peer)
                .is_some_and(|p| p.safety_code == code)
        {
            return Err(GroupError::forbidden("设备安全码未通过双向认证。"));
        }
        Ok(fingerprint)
    }

    pub(super) async fn clear_phone(&self, peer: &str) -> GroupResult<()> {
        // Attempt both forms of local revocation even if one fails.
        let forgotten = self.api.phones.forget(peer);
        let local = self
            .transport("lan.channel.taskAccess", json!({"op":"status"}))
            .await?;
        if local["peerId"] == peer {
            self.transport("lan.channel.taskAccess", json!({"op":"revoke"}))
                .await?;
        }
        forgotten
    }

    pub(super) async fn trust_phone(&self, input: &Value) -> GroupResult<Value> {
        let _guard = self.api.phones.guard.lock().await;
        let peer = id(input, "peerId")?;
        let code = field(input, "safetyCode")?;
        let fingerprint = self.verified_peer(peer, code).await?;
        let account = self.local()?["account"]["id"]
            .as_str()
            .ok_or_else(invalid)?
            .to_owned();
        let chosen = json!({
            "phone":peer, "safetyCode":code,
            "control":input["control"] == true, "team":input["shareTeam"] == true,
            "rooms":input["shareRooms"] == true, "project":input["project"],
        });
        let answer = self.api.post("/v1/trust", &chosen).await?;
        let save = async {
            // A change of scope replaces any prior live grant for this phone.
            self.clear_phone(peer).await?;
            let trust: Trust = serde_json::from_value(answer.clone()).map_err(|_| invalid())?;
            if Uuid::parse_str(&trust.version).is_err()
                || trust.host != self.groups.instance_id()
                || trust.phone != peer
                || trust.control != chosen["control"]
                || trust.share_team != chosen["team"]
                || trust.share_rooms != chosen["rooms"]
                || json!(trust.project) != chosen["project"]
                || self.channel.connect_peer_fingerprint(peer).as_ref() != Some(&fingerprint)
                || self.closed.load(Ordering::Acquire)
            {
                return Err(invalid());
            }
            let record = Consent {
                trust,
                share_chats: input["shareChats"] == true,
                account,
                host_fingerprint: self.channel.identity().fingerprint.clone(),
                phone_fingerprint: fingerprint,
            };
            crate::store::write_json_atomic(&self.api.phones.path(peer), &record)
                .map_err(GroupError::io)
        }
        .await;
        if let Err(e) = save {
            let _ = self.api.delete(&format!("/v1/grants/{peer}")).await;
            return Err(e);
        }
        Ok(answer)
    }

    pub(super) async fn open_trusted_session(&self, input: &Value) -> GroupResult<Value> {
        let peer = id(input, "peerId")?;
        let code = field(input, "safetyCode")?;
        let version = id(input, "trustVersion")?;
        if Uuid::parse_str(version).is_err() {
            return Err(invalid());
        }
        self.verified_peer(peer, code).await?;
        // Only identify the prior decision. The handset cannot request a
        // different scope or lifetime.
        let grant = self
            .api
            .post(
                &format!("/v1/trust/{peer}/session"),
                &json!({"trustVersion":version,"safetyCode":code}),
            )
            .await?;
        let expiry = grant["expiresAt"].as_i64().unwrap_or_default();
        if grant["host"] != peer
            || grant["phone"] != self.groups.instance_id()
            || grant["trustVersion"] != version
            || Uuid::parse_str(id(&grant, "version")?).is_err()
            || expiry <= now()
            || expiry > now() + SESSION_SECONDS + MAX_CLOCK_SKEW
        {
            return Err(invalid());
        }
        Ok(grant)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trusted_phone_accepts_only_its_own_unexpired_exact_scope() {
        let trust = Trust {
            host: "host".into(),
            phone: "phone".into(),
            version: Uuid::new_v4().to_string(),
            control: false,
            share_team: false,
            share_rooms: false,
            project: Some("one".into()),
        };
        let valid = json!({
            "host":"host", "phone":"phone", "trustVersion":trust.version,
            "control":false, "shareTeam":false, "shareRooms":false, "project":"one",
            "version":Uuid::new_v4(), "expiresAt":910,
        });
        assert!(trust.permits(&valid, 10));
        assert!(trust.permits(&valid, 9));
        assert!(!trust.permits(&valid, 910));
        for (key, value) in [
            ("host", json!("other")),
            ("phone", json!("other")),
            ("trustVersion", json!(Uuid::new_v4())),
            ("expiresAt", json!(4000)),
            ("control", json!(true)),
            ("shareTeam", json!(true)),
            ("shareRooms", json!(true)),
            ("project", Value::Null),
        ] {
            let mut changed = valid.clone();
            changed[key] = value;
            assert!(!trust.permits(&changed, 10), "{key}");
        }
    }
}
