//! Invitation redemption uses the same device identity as the existing peer protocol.
use super::{identity::TlsIdentity, relay::RelayConfig};
use anyhow::{anyhow, bail, Result};
use base64::Engine;
use ring::{rand::SystemRandom, signature::{EcdsaKeyPair, ECDSA_P256_SHA256_ASN1_SIGNING}};
use serde_json::{json, Value};
use std::time::Duration;

fn endpoint(link: &str) -> Result<(reqwest::Url, String)> {
    let mut u = reqwest::Url::parse(link.trim())?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() || !u.username().is_empty() || u.password().is_some() || u.query().is_some() || u.fragment().is_some() {
        bail!("请输入有效的群邀请链接");
    }
    let code = u.path().strip_prefix("/invite/").filter(|c| c.len() == 43 && c.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')).ok_or_else(|| anyhow!("请输入完整的群邀请链接"))?.to_string();
    u.set_path(&format!("/v1/invites/{code}"));
    Ok((u, code))
}
async fn answer(response: reqwest::Response) -> Result<Value> {
    let status = response.status();
    let bytes = response.bytes().await?;
    if bytes.len() > 65536 { bail!("邀请响应过大"); }
    let value: Value = serde_json::from_slice(&bytes)?;
    if !status.is_success() { bail!("{}", value["error"].as_str().unwrap_or("邀请请求失败")); }
    Ok(value)
}
fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder().timeout(Duration::from_secs(15)).redirect(reqwest::redirect::Policy::none()).build()?)
}
pub async fn preview(link: &str) -> Result<Value> {
    let (u, _) = endpoint(link)?;
    let mut data = answer(client()?.get(u.clone()).send().await?).await?;
    data["server"] = json!(u.origin().ascii_serialization());
    Ok(data)
}
pub async fn redeem(link: &str, expected: &str, identity: &TlsIdentity) -> Result<(RelayConfig, Value)> {
    let (u, _) = endpoint(link)?;
    let http = client()?;
    let mut challenge_url = u.clone(); challenge_url.set_path(&format!("{}/challenge", u.path()));
    let challenge = answer(http.post(challenge_url).json(&json!({})).send().await?).await?;
    let nonce = challenge["nonce"].as_str().filter(|n| n.len() <=128).ok_or_else(|| anyhow!("邀请挑战无效"))?;
    let rng = SystemRandom::new();
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, identity.private_key_der(), &rng).map_err(|_| anyhow!("设备身份不可用"))?;
    let signature = key.sign(&rng, format!("worldbase-relay-v1\n{nonce}").as_bytes()).map_err(|_| anyhow!("设备签名失败"))?;
    let mut redeem_url = u.clone(); redeem_url.set_path(&format!("{}/redeem", u.path()));
    let mut data = answer(http.post(redeem_url).json(&json!({"nonce":nonce,"certificate":identity.certificate_pem(),"signature":base64::engine::general_purpose::STANDARD.encode(signature.as_ref()),"announcement":{"instanceId":identity.instance_id()},"groupId":expected})).send().await?).await?;
    if data["groupId"].as_str() != Some(expected) { bail!("邀请对应的群已变化，请重新预览"); }
    let token = data.as_object_mut().and_then(|d| d.remove("token")).and_then(|v| v.as_str().map(str::to_owned)).ok_or_else(||anyhow!("缺少设备凭证"))?;
    let mut base = u.clone(); base.set_path(""); let scheme = if u.scheme()=="https" {"wss"} else {"ws"}; base.set_scheme(scheme).map_err(|_|anyhow!("无效的连接地址"))?;
    let config = RelayConfig {url:base.to_string(),token,force_relay:false}; config.validate()?;
    Ok((config,data))
}
