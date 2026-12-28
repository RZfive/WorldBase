//! End-to-end encrypted BYOK snapshots. A separate, randomly generated
//! recovery code is supplied for each operation by the local unlock screen.
//! No code, plaintext entry or derived AES key is persisted by Connect.
//! Only the private local import adapter may receive a single selected key.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
mod crypto;
use crypto::{new_code, FORMAT};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

const PATH: &str = "/v1/vault";
const CAPACITY: usize = 8192;
const MAX_ENTRIES: usize = 16;

fn unavailable() -> GroupError {
    GroupError::unavailable("无法安全生成密钥，请重试。")
}
fn locked() -> GroupError {
    GroupError::invalid("无法解锁，请确认账号和恢复码。")
}
fn full() -> GroupError {
    GroupError::invalid("密钥备份已满，请先移除不再使用的条目。")
}
fn random<const N: usize>() -> GroupResult<[u8; N]> {
    let mut buf = [0; N];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| unavailable())?;
    Ok(buf)
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Provider {
    name: String,
    base_url: String,
    api_protocol: String,
    active_model: String,
    api_key: String,
}
impl Drop for Provider {
    fn drop(&mut self) {
        self.api_key.zeroize();
    }
}

impl Provider {
    fn normalize(&mut self) -> GroupResult<()> {
        let bad = || {
            GroupError::invalid(
                "请选择已保存 API Key 的 HTTPS 供应商，地址不能包含账号、参数或片段。",
            )
        };
        let url = reqwest::Url::parse(&self.base_url).map_err(|_| bad())?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || self.base_url.len() > 512
            || self.name.trim().is_empty()
            || self.name.len() > 192
            || self.active_model.len() > 256
            || self.api_key.is_empty()
            || self.api_key.len() > 3072
            || !self.api_key.bytes().all(|b| b.is_ascii_graphic())
            || [&self.name, &self.base_url, &self.active_model]
                .iter()
                .any(|s| {
                    s.chars().any(char::is_control)
                        || (self.api_key.len() >= 6 && s.contains(&self.api_key))
                })
            || !matches!(
                self.api_protocol.as_str(),
                "" | "openai-chat" | "openai-responses" | "anthropic"
            )
        {
            return Err(bad());
        }
        self.base_url = url.as_str().trim_end_matches('/').to_owned();
        self.name = self.name.trim().to_owned();
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    id: Uuid,
    provider: Provider,
}
#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Vault {
    // A random one-version write permission. Never derived from the user's
    // recovery code. The service retains its hash, never the next value.
    writer: String,
    entries: Vec<Entry>,
}
impl Drop for Vault {
    fn drop(&mut self) {
        self.writer.zeroize();
    }
}
impl Vault {
    fn visible(&self) -> Vec<Value> {
        self.entries
            .iter()
            .map(|e| {
                json!({
                    "id":e.id, "name":e.provider.name,"baseUrl":e.provider.base_url,
                    "apiProtocol":e.provider.api_protocol,"activeModel":e.provider.active_model,
                })
            })
            .collect()
    }
    fn add(&mut self, mut provider: Provider) -> GroupResult<()> {
        provider.normalize()?;
        // Updating the same provider is an explicit upload. An endpoint or
        // protocol change is a separate entry and never redirects a saved key.
        if let Some(old) = self.entries.iter_mut().find(|e| {
            e.provider.base_url == provider.base_url
                && e.provider.name == provider.name
                && e.provider.api_protocol == provider.api_protocol
        }) {
            old.provider = provider;
        } else {
            if self.entries.len() >= MAX_ENTRIES {
                return Err(full());
            }
            self.entries.push(Entry {
                id: Uuid::new_v4(),
                provider,
            });
        }
        Ok(())
    }
    fn seal(&mut self, code: &str, account: &str, revision: u64) -> GroupResult<Value> {
        let previous = Zeroizing::new(std::mem::take(&mut self.writer));
        self.writer = B64.encode(random::<32>()?);
        let verifier = format!("{:x}", Sha256::digest(self.writer.as_bytes()));
        let mut plain = Zeroizing::new(serde_json::to_vec(self).map_err(|_| invalid())?);
        if plain.len() > CAPACITY {
            return Err(full());
        }
        plain.resize(CAPACITY, b' ');
        let ciphertext = crypto::encrypt(code, account, revision + 1, &mut plain)?;
        let mut body = json!({"operation":"write","format":FORMAT,"revision":revision,
            "ciphertext":ciphertext,"verifier":verifier});
        if !previous.is_empty() {
            body["writer"] = json!(previous.as_str());
        }
        Ok(body)
    }
    fn open(code: &str, account: &str, revision: u64, ciphertext: &str) -> GroupResult<Self> {
        let bytes = crypto::decrypt(code, account, revision, ciphertext)?;
        let mut vault: Self = serde_json::from_slice(&bytes).map_err(|_| locked())?;
        if vault.writer.len() != 43 || vault.entries.len() > MAX_ENTRIES {
            return Err(locked());
        }
        for entry in &mut vault.entries {
            entry.provider.normalize().map_err(|_| locked())?;
        }
        Ok(vault)
    }
}

fn metadata(value: &Value) -> GroupResult<Value> {
    let enabled = value["enabled"].as_bool().ok_or_else(invalid)?;
    Ok(
        json!({"enabled":enabled,"revision":revision(value)?,"updatedAt":value["updatedAt"].as_i64()}),
    )
}

fn entry_id(input: &Value) -> GroupResult<Uuid> {
    field(input, "entryId")?.parse().map_err(|_| invalid())
}
fn revision(v: &Value) -> GroupResult<u64> {
    v["revision"]
        .as_u64()
        .filter(|r| *r < 9_007_199_254_740_991)
        .ok_or_else(invalid)
}
impl Space {
    pub(super) async fn vault(&self, input: &Value) -> GroupResult<Value> {
        let action = input["action"].as_str().ok_or_else(invalid)?;
        let binding = self.local()?;
        let account = field(&binding["account"], "id")?;
        match action {
            "status" => return metadata(&self.api.get("/v1/vault/status").await?),
            "generate" => return Ok(json!({"code":new_code()?})),
            "clear" => {
                let suffix = account
                    .get(account.len().saturating_sub(8)..)
                    .ok_or_else(invalid)?;
                if field(input, "confirmation")? != suffix {
                    return Err(invalid());
                }
                let result = self
                    .api
                    .post(
                        PATH,
                        &json!({
                            "operation":"clear","revision":revision(input)?,"confirmAccount":account
                        }),
                    )
                    .await?;
                if result["enabled"] != false || revision(&result)? != revision(input)? + 1 {
                    return Err(invalid());
                }
                return metadata(&result);
            }
            "unlock" | "put" | "import" | "remove" | "rotate" => {}
            _ => return Err(invalid()),
        }
        let code = field(input, "recovery")?;
        let expected = revision(input)?;
        let data = self.api.get(PATH).await?;
        if data["format"] != FORMAT || revision(&data)? != expected {
            return Err(GroupError::invalid("密钥备份已变化，请刷新后重新解锁。"));
        }
        let mut vault = match data["ciphertext"].as_str() {
            Some(blob) => Vault::open(code, account, expected, blob)?,
            None if data.get("ciphertext") == Some(&Value::Null) && action == "put" => {
                Vault::default()
            }
            _ => return Err(locked()),
        };
        let mut dest = code;
        match action {
            "unlock" => {
                return Ok(json!({"entries":vault.visible(),"enabled":true,
                "revision":expected,"updatedAt":data["updatedAt"].as_i64()}))
            }
            "put" => {
                let id = field(input, "sourceId")?;
                if id.starts_with("wbk-") && !id.starts_with(&format!("wbk-{account}-")) {
                    return Err(invalid());
                }
                let provider =
                    serde_json::from_value(input["source"].clone()).map_err(|_| invalid())?;
                vault.add(provider)?;
            }
            "import" => {
                let id = entry_id(input)?;
                let entry = vault
                    .entries
                    .iter()
                    .find(|e| e.id == id)
                    .ok_or_else(invalid)?;
                if input["expectedUrl"] != entry.provider.base_url {
                    return Err(GroupError::invalid(
                        "供应商地址已变化，请重新解锁并核对地址。",
                    ));
                }
                // A stable, account-specific local id avoids overwriting a
                // similarly named provider in this or another account.
                let mut selected = serde_json::to_value(&entry.provider).map_err(|_| invalid())?;
                selected["id"] = json!(format!("wbk-{account}-{id}"));
                return Ok(json!({"transfer":selected}));
            }
            "remove" => {
                let id = entry_id(input)?;
                let index = vault
                    .entries
                    .iter()
                    .position(|e| e.id == id)
                    .ok_or_else(invalid)?;
                vault.entries.remove(index);
            }
            "rotate" => {
                dest = field(input, "newRecovery")?;
                if dest == code {
                    return Err(invalid());
                }
            }
            _ => return Err(invalid()),
        }
        let encrypted = vault.seal(dest, account, expected)?;
        let status = self.api.post(PATH, &encrypted).await?;
        if status["enabled"] != true || revision(&status)? != expected + 1 {
            return Err(GroupError::unavailable("请刷新并核对密钥备份。"));
        }
        Ok(
            json!({"enabled":true,"revision":expected+1,"updatedAt":status["updatedAt"].as_i64(),
            "entries":vault.visible()}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SAMPLE: &str = "sample-secret-not-a-real-key";
    fn sample() -> Provider {
        Provider {
            name: "Test provider".into(),
            base_url: "https://example.test/v1/".into(),
            api_key: SAMPLE.into(),
            api_protocol: "openai-chat".into(),
            active_model: "demo".into(),
        }
    }
    #[test]
    fn vault_binds_account_version_and_all_bytes_and_never_exports_a_key_in_the_preview() {
        let code = new_code().unwrap();
        let mut v = Vault::default();
        v.add(sample()).unwrap();
        v.add(sample()).unwrap();
        assert_eq!(v.entries.len(), 1);
        let sealed = v.seal(&code, "owner", 0).unwrap();
        let body = sealed["ciphertext"].as_str().unwrap();
        assert_eq!(body.len(), 13051);
        assert_eq!(sealed["format"], FORMAT);
        assert_eq!(code.len(), 92);
        for value in [sealed.to_string(), json!(v.visible()).to_string()] {
            for forbidden in ["apiKey", SAMPLE, &code, &v.writer] {
                assert!(!value.contains(forbidden));
            }
        }
        assert!(!sealed.to_string().contains("example.test"));
        assert_eq!(
            Vault::open(&code, "owner", 1, body).unwrap().entries[0]
                .provider
                .api_key,
            SAMPLE
        );
        assert!(Vault::open(&code, "different", 1, body).is_err());
        assert!(Vault::open(&code, "owner", 2, body).is_err());
        assert!(Vault::open(&new_code().unwrap(), "owner", 1, body).is_err());
        assert!(Vault::open("password", "owner", 1, body).is_err());
        for index in [0, 1567, 1568, 1579, 1580, 9768, 9787] {
            let mut modified = B64.decode(body).unwrap();
            modified[index] ^= 1;
            assert!(Vault::open(&code, "owner", 1, &B64.encode(modified)).is_err());
        }
        let second = v.seal(&code, "owner", 1).unwrap();
        assert_ne!(second["ciphertext"], sealed["ciphertext"]);
        let next = B64.decode(second["ciphertext"].as_str().unwrap()).unwrap();
        let first = B64.decode(body).unwrap();
        assert_ne!(&first[..1568], &next[..1568]);
        assert_ne!(&first[1568..1580], &next[1568..1580]);
        assert_ne!(second["verifier"], sealed["verifier"]);
        assert_eq!(
            sealed["verifier"],
            format!(
                "{:x}",
                Sha256::digest(second["writer"].as_str().unwrap().as_bytes())
            )
        );
    }
    #[test]
    fn vault_rejects_out_of_scope_fields_addresses_and_oversize_snapshots() {
        let mut v = Vault::default();
        for url in [
            "http://example.test",
            "https://u:p@example.test",
            "https://example.test/?key=value",
            "https://example.test/#x",
            "file:///tmp/a",
        ] {
            let mut p = sample();
            p.base_url = url.into();
            assert!(v.add(p).is_err());
        }
        let mut extra = serde_json::to_value(sample()).unwrap();
        extra["oauth"] = json!("other");
        assert!(serde_json::from_value::<Provider>(extra).is_err());
        for i in 0..4 {
            let mut p = sample();
            p.name = format!("test-{i}");
            p.api_key = "s".repeat(2400);
            v.add(p).unwrap();
        }
        assert!(v.seal(&new_code().unwrap(), "owner", 0).is_err());
    }
}
