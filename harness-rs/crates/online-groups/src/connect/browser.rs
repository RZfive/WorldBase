//! Tab-bound, short-lived web access. Only the native approval path can
//! install a task grant. The Worker relays opaque, non-queued envelopes.
use super::{api::Api, field, invalid, now, offline};
use crate::{GroupError, GroupResult, HostBridge};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use libcrux_ml_kem::mlkem1024::{self, MlKem1024PublicKey};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    hkdf::{Salt, HKDF_SHA256},
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, UNIX_EPOCH},
};
use uuid::Uuid;
use worldbase_lan::channel::{api::safety_code, task_link::BrowserTasks};
use zeroize::Zeroizing;

struct Access {
    id: Uuid,
    code: String,
    secret: Zeroizing<[u8; 32]>,
    tasks: BrowserTasks,
    until: AtomicI64,
    renewable: bool,
    checks: tokio::sync::Mutex<Replay>,
}

enum Replay {
    Legacy(HashSet<Uuid>),
    Sequence(u64),
}

impl Replay {
    fn accept(&mut self, request: Uuid, query: &mut Value) -> bool {
        match self {
            Self::Legacy(seen) => seen.len() < 1024 && seen.insert(request),
            Self::Sequence(last) => {
                let Some(next) = query
                    .as_object_mut()
                    .and_then(|obj| obj.remove("sequence"))
                    .and_then(|value| value.as_u64())
                    .filter(|value| *value > *last)
                else {
                    return false;
                };
                *last = next;
                true
            }
        }
    }
}

#[derive(Default)]
struct Slot {
    revision: u64,
    active: Option<Arc<Access>>,
}

impl Slot {
    fn clear(&mut self) {
        self.revision = self.revision.wrapping_add(1);
        if let Some(active) = self.active.take() {
            active.tasks.revoke();
        }
    }
    fn contains(&self, access: &Arc<Access>) -> bool {
        self.active.as_ref().is_some_and(|a| Arc::ptr_eq(a, access))
    }
}

pub(super) struct BrowserControl {
    host: Option<Arc<dyn HostBridge>>,
    slot: Mutex<Slot>,
}

fn key(secret: &[u8], iv: &[u8], info: &[u8]) -> Option<LessSafeKey> {
    let prk = Salt::new(HKDF_SHA256, iv).extract(secret);
    let info = [info];
    let derived = prk.expand(&info, &AES_256_GCM).ok()?;
    Some(LessSafeKey::new(UnboundKey::from(derived)))
}

fn open(secret: &[u8], info: &str, packet: &str) -> Option<Value> {
    if !(39..=12000).contains(&packet.len()) {
        return None;
    }
    let mut bytes = Zeroizing::new(B64.decode(packet).ok()?);
    let (iv, body) = bytes.split_at_mut(12);
    let data = key(secret, iv, info.as_bytes())?
        .open_in_place(
            Nonce::try_assume_unique_for_key(iv).ok()?,
            Aad::from(info.as_bytes()),
            body,
        )
        .ok()?;
    serde_json::from_slice(data).ok()
}

fn seal(secret: &[u8], info: &str, value: &Value) -> Option<String> {
    let mut bytes = Zeroizing::new(serde_json::to_vec(value).ok()?);
    if bytes.len() > 44000 {
        return None;
    }
    let mut iv = [0; 12];
    SystemRandom::new().fill(&mut iv).ok()?;
    key(secret, &iv, info.as_bytes())?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(info.as_bytes()),
            &mut *bytes,
        )
        .ok()?;
    Some(B64.encode([iv.as_slice(), bytes.as_slice()].concat()))
}

fn deadline(info: &Value, renewable: bool, at: i64) -> Option<i64> {
    let cap = if renewable { 300 } else { 900 };
    let until = info["expiresAt"].as_i64()?.min(at + cap);
    (until > at).then_some(until)
}

fn matches_id(info: &Value, id: Uuid, renewable: bool) -> bool {
    match info.get("id") {
        Some(value) => value == &json!(id),
        None => !renewable, // Legacy workers only return the ID in the URL.
    }
}

fn review_delay(remaining: i64, renewable: bool) -> Duration {
    // No recurring reads on an active tab that is already dispatching.
    // Near expiry, leave room for a delayed browser heartbeat or network retry.
    let seconds = if !renewable {
        remaining
    } else {
        (remaining - 30).max(8).min(remaining)
    };
    Duration::from_secs(seconds.max(0) as u64)
}

async fn watch(api: Weak<Api>, access: Weak<Access>) {
    loop {
        let Some(active) = access.upgrade() else {
            break;
        };
        let until = active.until.load(Ordering::Acquire);
        let delay = review_delay(until - now(), active.renewable);
        drop(active);
        tokio::time::sleep(delay).await;
        let (Some(api), Some(active)) = (api.upgrade(), access.upgrade()) else {
            break;
        };
        if !api.browser.live(&active) {
            break;
        }
        if !active.renewable || until != active.until.load(Ordering::Acquire) {
            continue;
        }
        // A packet in flight already performs the same check.
        if let Ok(_guard) = active.checks.try_lock() {
            api.browser.check(&api, &active).await;
        };
    }
}

impl BrowserControl {
    pub fn new(host: Option<Arc<dyn HostBridge>>) -> Self {
        Self {
            host,
            slot: Mutex::default(),
        }
    }

    pub fn revoke(&self, id: Option<Uuid>) {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if id.is_none_or(|id| slot.active.as_ref().is_some_and(|a| a.id == id)) {
            slot.clear();
        }
    }

    fn live(&self, active: &Arc<Access>) -> bool {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if !slot.contains(active) {
            return false;
        }
        if active.until.load(Ordering::Acquire) <= now() {
            slot.clear();
            return false;
        }
        true
    }

    // Revalidate the original object under the same lock used by local logout.
    // A delayed GET can neither extend an expired lease nor replace a new tab.
    fn apply_check(&self, active: &Arc<Access>, result: GroupResult<Value>) -> bool {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if !slot.contains(active) {
            return false;
        }
        let at = now();
        let old = active.until.load(Ordering::Acquire);
        if old > at {
            match result {
                Err(e) if e.code == crate::code::UNAVAILABLE => return false,
                Ok(info)
                    if info["approved"] == true
                        && info["safetyCode"] == active.code
                        && matches_id(&info, active.id, active.renewable)
                        && (!active.renewable || info["renewable"] == true) =>
                {
                    if let Some(until) = deadline(&info, active.renewable, at) {
                        if !active.renewable {
                            return true;
                        }
                        if active
                            .tasks
                            .renew(UNIX_EPOCH + Duration::from_secs(until as u64))
                        {
                            active.until.store(until, Ordering::Release);
                            return true;
                        }
                    }
                }
                _ => {}
            }
        }
        slot.clear();
        false
    }

    async fn check(&self, api: &Api, active: &Arc<Access>) -> bool {
        let remaining = active.until.load(Ordering::Acquire) - now();
        if remaining <= 0 {
            self.live(active);
            return false;
        }
        let path = format!("/v1/web-controls/{}", active.id);
        let result = tokio::time::timeout(
            Duration::from_secs(remaining.min(10) as u64),
            api.get(&path),
        )
        .await
        .unwrap_or_else(|_| Err(offline()));
        self.apply_check(active, result)
    }

    pub async fn decide(
        &self,
        api: &Arc<Api>,
        instance: &str,
        input: &Value,
    ) -> GroupResult<Value> {
        let host = self.host.clone().ok_or_else(invalid)?;
        let id = Uuid::parse_str(field(input, "requestId")?).map_err(|_| invalid())?;
        let approved = input["approved"].as_bool().ok_or_else(invalid)?;
        let code = field(input, "safetyCode")?;
        let path = format!("/v1/web-controls/{id}");
        if !approved {
            // A network failure during revocation cannot preserve local access.
            self.revoke(Some(id));
            return api
                .post(&path, &json!({"safetyCode":code,"encapsulation":null}))
                .await;
        }
        let revision = self.slot.lock().unwrap_or_else(|e| e.into_inner()).revision;
        let info = api.get(&path).await?;
        let renewable = info["renewable"] == true;
        let encoded = info["publicKey"]
            .as_str()
            .filter(|s| s.len() == 2091)
            .ok_or_else(invalid)?;
        if info["approved"] != false
            || !matches_id(&info, id, renewable)
            || info["safetyCode"] != code
            || safety_code(&format!("wb-web-v1/{id}/{instance}/{encoded}")) != code
        {
            return Err(GroupError::forbidden("请重新核对浏览器安全码。"));
        }
        let raw = B64.decode(encoded).map_err(|_| invalid())?;
        let public = MlKem1024PublicKey::try_from(raw.as_slice()).map_err(|_| invalid())?;
        if !mlkem1024::validate_public_key(&public) {
            return Err(invalid());
        }
        let mut seed = [0; 32];
        SystemRandom::new().fill(&mut seed).map_err(|_| offline())?;
        let (kem, shared) = mlkem1024::encapsulate(&public, seed);
        let secret = Zeroizing::new(shared);
        let mut body = json!({"safetyCode":code, "encapsulation":B64.encode(kem.as_slice())});
        if renewable {
            body["renewable"] = json!(true);
        }
        let result = api.post(&path, &body).await?;
        if renewable != (result["renewable"] == true) {
            return Err(invalid());
        }
        let until = deadline(&result, renewable, now()).ok_or_else(invalid)?;
        let expires = UNIX_EPOCH + Duration::from_secs(until as u64);
        let tasks = BrowserTasks::new(host, id, code.into(), expires);
        // Old approval screens only promised access to task metadata.
        // A renewable lease alone must never enlarge those permissions.
        let tasks = if renewable && input["conversations"] == true {
            tasks.with_conversations()
        } else {
            tasks
        };
        let access = Arc::new(Access {
            id,
            code: code.into(),
            renewable,
            until: AtomicI64::new(until),
            secret,
            tasks,
            checks: tokio::sync::Mutex::new(if renewable {
                Replay::Sequence(0)
            } else {
                Replay::Legacy(HashSet::new())
            }),
        });
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if slot.revision != revision {
            return Err(invalid());
        }
        slot.clear();
        slot.active = Some(access.clone());
        tokio::spawn(watch(Arc::downgrade(api), Arc::downgrade(&access)));
        Ok(json!({"ok":true,"expiresAt":until,"renewable":renewable}))
    }

    pub async fn receive(&self, api: &Api, frame: &Value) -> Option<String> {
        let id = Uuid::parse_str(frame["id"].as_str()?).ok()?;
        let request = Uuid::parse_str(frame["requestId"].as_str()?).ok()?;
        let expires = frame["expiresAt"].as_i64()?;
        let active = self.slot.lock().ok()?.active.clone()?;
        if active.id != id || !self.live(&active) || expires <= now() || expires > now() + 30 {
            return None;
        }
        let context = format!("wb-web-v1/{id}/{request}");
        let mut query = open(
            active.secret.as_slice(),
            &format!("{context}/request"),
            frame["packet"].as_str()?,
        )?;
        {
            // Serialize only the per-packet cloud check, not host callbacks.
            let mut checks = active.checks.lock().await;
            if expires <= now() || !self.live(&active) || !checks.accept(request, &mut query) {
                return None;
            }
            if !self.check(api, &active).await || expires <= now() || !self.live(&active) {
                return None;
            }
        }
        let response = active.tasks.answer(query).await;
        if expires <= now() || !self.live(&active) {
            return None;
        }
        seal(
            active.secret.as_slice(),
            &format!("{context}/reply"),
            &response,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(renewable: bool) -> (BrowserControl, Arc<Access>) {
        let host = Arc::new(crate::NoHost);
        let browser = BrowserControl::new(Some(host.clone()));
        let id = Uuid::new_v4();
        let until = now() + 25;
        let code = "ABCD 1234 5678".to_string();
        let active = Arc::new(Access {
            id,
            renewable,
            until: AtomicI64::new(until),
            secret: Zeroizing::new([42; 32]),
            tasks: BrowserTasks::new(
                host,
                id,
                code.clone(),
                UNIX_EPOCH + Duration::from_secs(until as u64),
            ),
            code,
            checks: tokio::sync::Mutex::new(if renewable {
                Replay::Sequence(0)
            } else {
                Replay::Legacy(HashSet::new())
            }),
        });
        browser.slot.lock().unwrap().active = Some(active.clone());
        (browser, active)
    }

    fn approved(active: &Access) -> Value {
        json!({
            "id":active.id, "safetyCode":active.code, "approved":true,
            "renewable": active.renewable, "expiresAt": now()+295,
        })
    }

    #[test]
    fn rolling_checks_advance_only_verified_leases_and_bound_network_retries() {
        let (browser, active) = session(true);
        let old = active.until.load(Ordering::Acquire);
        assert_eq!(deadline(&json!({"expiresAt":9999}), true, 100), Some(400));
        assert_eq!(review_delay(300, true), Duration::from_secs(270));
        assert_eq!(review_delay(31, true), Duration::from_secs(8));
        assert_eq!(review_delay(5, true), Duration::from_secs(5));
        assert!(!browser.apply_check(&active, Err(offline())));
        assert!(browser.live(&active));
        assert_eq!(active.until.load(Ordering::Acquire), old);
        let info = approved(&active);
        assert!(browser.apply_check(&active, Ok(info.clone())));
        assert_eq!(
            active.until.load(Ordering::Acquire),
            info["expiresAt"].as_i64().unwrap()
        );
        active.until.store(now() - 1, Ordering::Release);
        assert!(!browser.apply_check(&active, Ok(info)));
        assert!(browser.slot.lock().unwrap().active.is_none());
    }

    #[tokio::test]
    async fn ended_mismatched_or_expired_grants_reject_late_checks_and_revoke_native_tasks() {
        for (field, bad) in [
            ("approved", json!(false)),
            ("renewable", json!(false)),
            ("id", json!(Uuid::new_v4())),
            ("safetyCode", json!("changed")),
            ("expiresAt", json!(now() - 1)),
        ] {
            let (browser, active) = session(true);
            let mut info = approved(&active);
            info[field] = bad;
            assert!(!browser.apply_check(&active, Ok(info)));
            assert!(!browser.apply_check(&active, Ok(approved(&active))));
            assert_eq!(
                active.tasks.answer(json!({"op":"list"})).await["status"],
                403
            );
        }
        let (browser, active) = session(true);
        assert!(!browser.apply_check(&active, Err(GroupError::new("connect-refused", "ended"))));
        assert!(!browser.live(&active));
    }

    #[test]
    fn local_logout_and_tab_replacement_cannot_be_undone_by_an_inflight_response() {
        let (browser, active) = session(true);
        browser.revoke(Some(Uuid::new_v4()));
        assert!(browser.live(&active));
        browser.revoke(Some(active.id));
        assert!(!browser.apply_check(&active, Ok(approved(&active))));
        let (_, next) = session(true);
        browser.slot.lock().unwrap().active = Some(next.clone());
        assert!(!browser.apply_check(&active, Err(invalid())));
        assert!(browser.live(&next));
        browser.revoke(None);
        assert!(!browser.apply_check(&next, Ok(approved(&next))));
    }

    #[test]
    fn rolling_packets_require_increasing_integers_without_a_request_count_limit() {
        let mut replay = Replay::Sequence(0);
        let id = Uuid::new_v4();
        assert!(!replay.accept(id, &mut json!({"op":"list"})));
        for invalid in [json!(null), json!(-1), json!(0), json!(1.5), json!("2")] {
            assert!(!replay.accept(id, &mut json!({"op":"list","sequence":invalid})));
        }
        for sequence in (1..=2600).step_by(2) {
            let mut query = json!({"op":"list","sequence":sequence});
            assert!(replay.accept(Uuid::new_v4(), &mut query));
            assert_eq!(query, json!({"op":"list"}));
            assert!(!replay.accept(
                Uuid::new_v4(),
                &mut json!({"op":"list","sequence":sequence})
            ));
        }
        assert!(!replay.accept(id, &mut json!({"op":"list","sequence":2})));
    }

    #[test]
    fn legacy_sessions_stay_bounded_and_reject_reused_request_ids() {
        let (browser, active) = session(false);
        let old = active.until.load(Ordering::Acquire);
        let mut info = approved(&active);
        info.as_object_mut().unwrap().remove("id");
        info.as_object_mut().unwrap().remove("renewable");
        assert!(browser.apply_check(&active, Ok(info)));
        assert_eq!(active.until.load(Ordering::Acquire), old);
        assert_eq!(deadline(&json!({"expiresAt":9999}), false, 100), Some(1000));
        assert_eq!(review_delay(900, false), Duration::from_secs(900));
        let mut seen = active.checks.try_lock().unwrap();
        let mut query = json!({"op":"list"});
        for _ in 0..1024 {
            let id = Uuid::new_v4();
            assert!(seen.accept(id, &mut query));
            assert!(!seen.accept(id, &mut query));
        }
        assert!(!seen.accept(Uuid::new_v4(), &mut query));
    }

    #[test]
    fn web_envelope_is_bound_to_session_request_and_direction() {
        let secret = [42; 32];
        let body = json!({"op":"command","text":"仅限测试"});
        let packet = seal(&secret, "session/request", &body).unwrap();
        assert_eq!(open(&secret, "session/request", &packet), Some(body));
        assert!(open(&secret, "session/reply", &packet).is_none());
        assert!(open(&secret, "other/request", &packet).is_none());
        assert!(open(&[43; 32], "session/request", &packet).is_none());
        assert!(open(&secret, "session/request", "invalid").is_none());
    }
}
