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
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};
use uuid::Uuid;
use worldbase_lan::channel::{api::safety_code, task_link::BrowserTasks};
use zeroize::Zeroizing;

struct Access {
    id: Uuid,
    secret: Zeroizing<[u8; 32]>,
    tasks: BrowserTasks,
    until: i64,
    seen: Mutex<HashSet<Uuid>>,
}

type Slot = Mutex<Option<Arc<Access>>>;
pub(super) struct BrowserControl {
    host: Option<Arc<dyn HostBridge>>,
    slot: Arc<Slot>,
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

fn remove(slot: &Slot, id: Option<Uuid>) {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = guard.as_ref().filter(|a| id.is_none_or(|id| a.id == id)) {
        active.tasks.revoke();
        *guard = None;
    }
}

impl BrowserControl {
    pub fn new(host: Option<Arc<dyn HostBridge>>) -> Self {
        Self {
            host,
            slot: Arc::default(),
        }
    }

    pub fn revoke(&self, id: Option<Uuid>) {
        remove(&self.slot, id);
    }

    pub async fn decide(&self, api: &Api, instance: &str, input: &Value) -> GroupResult<Value> {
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
        let info = api.get(&path).await?;
        let encoded = info["publicKey"]
            .as_str()
            .filter(|s| s.len() == 2091)
            .ok_or_else(invalid)?;
        if info["approved"] != false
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
        let result = api
            .post(
                &path,
                &json!({"safetyCode":code, "encapsulation":B64.encode(kem.as_slice())}),
            )
            .await?;
        let lifetime = (result["expiresAt"].as_i64().ok_or_else(invalid)? - now()).min(900);
        if lifetime <= 0 {
            return Err(invalid());
        }
        let until = now() + lifetime;
        let expires = UNIX_EPOCH + Duration::from_secs(until as u64);
        let access = Arc::new(Access {
            id,
            until,
            secret,
            tasks: BrowserTasks::new(host, id, code.into(), expires),
            seen: Mutex::default(),
        });
        self.revoke(None);
        *self.slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(access);
        let slot = Arc::downgrade(&self.slot);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(lifetime as u64)).await;
            if let Some(slot) = slot.upgrade() {
                remove(&slot, Some(id));
            }
        });
        Ok(json!({"ok":true,"expiresAt":until}))
    }

    pub async fn receive(&self, api: &Api, frame: &Value) -> Option<String> {
        let id = Uuid::parse_str(frame["id"].as_str()?).ok()?;
        let request = Uuid::parse_str(frame["requestId"].as_str()?).ok()?;
        let expires = frame["expiresAt"].as_i64()?;
        let active = self.slot.lock().ok()?.clone()?;
        if active.id != id || active.until <= now() || expires <= now() || expires > now() + 30 {
            return None;
        }
        let context = format!("wb-web-v1/{id}/{request}");
        let query = open(
            active.secret.as_slice(),
            &format!("{context}/request"),
            frame["packet"].as_str()?,
        )?;
        {
            // Never re-run a request, even after a connection is replaced.
            let mut seen = active.seen.lock().ok()?;
            if seen.len() >= 1024 || !seen.insert(request) {
                return None;
            }
        }
        // Cloud and native consent must both be live at dispatch. A web cookie
        // cannot replace this explicit, certificate-authenticated host check.
        let info = api.get(&format!("/v1/web-controls/{id}")).await.ok()?;
        if info["approved"] != true
            || info["expiresAt"].as_i64()? <= now()
            || expires <= now()
            || !self
                .slot
                .lock()
                .ok()?
                .as_ref()
                .is_some_and(|x| Arc::ptr_eq(x, &active))
        {
            return None;
        }
        let response = active.tasks.answer(query).await;
        if expires <= now() || active.until <= now() {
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
