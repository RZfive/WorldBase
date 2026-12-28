//! Local adapter between the phone's provider settings and the encrypted
//! Connect snapshot. Peers have no route to this embedded-only RPC.
use super::*;
use worldbase_protocol::types::{ProviderEntry, ProvidersConfig};

fn invalid() -> ErrorObject {
    ErrorObject::invalid_params("请重新选择本机供应商并核对地址。")
}
fn storage() -> ErrorObject {
    unavailable("无法读取或保存本机供应商配置。")
}

fn read(hub: &Hub) -> Result<ProvidersConfig, ErrorObject> {
    match hub.store.get_setting("providers").map_err(|_| storage())? {
        Some(v) => serde_json::from_value(v).map_err(|_| storage()),
        None => Ok(ProvidersConfig::default()),
    }
}

fn preview(p: &ProviderEntry, account: &str) -> Option<Value> {
    if p.id.starts_with("wbk-") && !p.id.starts_with(&format!("wbk-{account}-")) {
        return None;
    }
    let url = reqwest::Url::parse(&p.base_url).ok()?;
    if p.api_key.is_empty()
        || p.id.is_empty()
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(
            p.api_protocol.as_str(),
            "" | "openai-chat" | "openai-responses" | "anthropic"
        )
        || [&p.name, &p.id, &p.base_url, &p.active_model]
            .iter()
            .any(|s| {
                s.chars().any(char::is_control) || (p.api_key.len() >= 6 && s.contains(&p.api_key))
            })
    {
        return None;
    }
    Some(json!({"id":p.id, "name":p.name,"baseUrl":p.base_url,
        "apiProtocol":p.api_protocol,"activeModel":p.active_model}))
}

fn apply(cfg: &mut ProvidersConfig, raw: Value) -> Reply {
    let mut entry: ProviderEntry = serde_json::from_value(raw).map_err(|_| invalid())?;
    let id = entry.id.clone();
    if !id.starts_with("wbk-") || entry.api_key.is_empty() {
        return Err(invalid());
    }
    if let Some(local) = cfg.providers.iter_mut().find(|p| p.id == id) {
        // Never redirect an existing credential or undo local model edits.
        if local.base_url != entry.base_url || local.api_protocol != entry.api_protocol {
            return Err(unavailable(
                "导入的供应商地址或协议已在本机修改，请先核对本机设置。",
            ));
        }
        local.api_key = entry.api_key;
    } else {
        if !entry.active_model.is_empty() {
            entry.models.push(
                serde_json::from_value(json!({"id":entry.active_model})).map_err(|_| invalid())?,
            );
        }
        cfg.providers.push(entry);
        if cfg.active_provider_id.is_none() {
            cfg.active_provider_id = Some(id.clone());
        }
    }
    Ok(json!({"saved":true,"id":id}))
}

impl MobileGroups {
    async fn native_connect(&self, request: Value) -> Reply {
        self.connect
            .call(request)
            .await
            .map_err(|e| ErrorObject::with_data(SERVER_ERROR, e.message, json!({"code":e.code})))
    }

    pub(super) async fn connect_call(&self, mut req: Value) -> Reply {
        if req["op"].as_str().map(str::trim) != Some("vault") {
            return self.native_connect(req).await;
        }
        let _guard = self.vault_lock.lock().await;
        let action = req["action"].as_str().ok_or_else(invalid)?.to_owned();
        if req.get("source").is_some()
            || req.get("transfer").is_some()
            || req.get("apiKey").is_some()
        {
            return Err(invalid());
        }
        if matches!(action.as_str(), "put" | "sources") {
            let accounts = self.native_connect(json!({"op":"accounts"})).await?;
            let account = accounts["accounts"]
                .as_array()
                .and_then(|list| list.iter().find(|a| a["spaceId"] == req["spaceId"]))
                .and_then(|a| a["account"]["id"].as_str())
                .ok_or_else(invalid)?;
            let hub = self.hub.upgrade().ok_or_else(storage)?;
            let cfg = read(&hub)?;
            if action == "sources" {
                let sources = cfg
                    .providers
                    .iter()
                    .filter_map(|p| preview(p, account))
                    .collect::<Vec<_>>();
                return Ok(json!({"sources":sources}));
            }
            let p = cfg
                .providers
                .iter()
                .find(|p| req["sourceId"] == p.id)
                .ok_or_else(invalid)?;
            let mut v = preview(p, account).ok_or_else(invalid)?;
            if req["expectedUrl"] != p.base_url {
                return Err(invalid());
            }
            v.as_object_mut().ok_or_else(invalid)?.remove("id");
            v["apiKey"] = json!(p.api_key);
            req["source"] = v;
        }
        let mut result = self.native_connect(req).await?;
        if action != "import" {
            if result.get("transfer").is_some() {
                return Err(invalid());
            }
            return Ok(result);
        }
        let hub = self.hub.upgrade().ok_or_else(storage)?;
        // Re-read after network I/O and merge only the confirmed provider.
        let mut cfg = read(&hub)?;
        let receipt = apply(&mut cfg, result["transfer"].take())?;
        hub.store
            .set_setting(
                "providers",
                &serde_json::to_value(cfg).map_err(|_| storage())?,
            )
            .map_err(|_| storage())?;
        Ok(receipt)
    }
}
