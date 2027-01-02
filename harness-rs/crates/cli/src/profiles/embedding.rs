//! A saved opt-in permits querying one desktop index. Never use the chat
//! gateway or a provider copied to another profile as a fallback.
use super::desktop::{read_settings, text};
use serde_json::Value;
use std::path::Path;
use worldbase_core::Hub;
use worldbase_memory::{QueryPermit, Store};
use worldbase_protocol::types::MemoryEmbeddingRuntimeConfig as Config;

fn unique<'a>(rows: &'a Value, id: &str) -> Option<&'a Value> {
    let mut matched = rows.as_array()?.iter().filter(|p| text(&p["id"]) == id);
    let item = matched.next()?;
    matched.next().is_none().then_some(item)
}

fn settings(dir: &Path) -> Option<Config> {
    let root = read_settings(dir).ok()??;
    let selected = &root["memoryEmbeddingSettings"];
    let provider = text(&selected["providerId"]);
    let model = text(&selected["modelId"]);
    if selected["enabled"] != true
        || selected["cliQueries"] != true
        || provider.is_empty()
        || model.is_empty()
    {
        return None;
    }
    let row = unique(&root["aiProviders"]["providers"], provider)?;
    let entry = unique(&row["embeddingModels"], model)?;
    let base = text(&row["baseUrl"]);
    let url = reqwest::Url::parse(base).ok()?;
    let secure = url.scheme() == "https"
        || (url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
    if !secure
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || base != text(&selected["cliEndpoint"])
        || entry["enabled"] == false
    {
        return None;
    }
    let config: Config = serde_json::from_value(serde_json::json!({
        "providerId":provider, "modelId":model, "apiKey":row["apiKey"], "baseUrl":base,
        "dimensions":entry["dimensions"], "distance":entry["distance"],
        "normalized":entry["normalized"],"queryPrefix":entry["queryPrefix"],"documentPrefix":entry["documentPrefix"],
    })).ok()?;
    if matches!(config.dimensions, Some(0))
        || !matches!(
            config.distance.as_deref(),
            None | Some("cosine" | "l2" | "dot")
        )
    {
        return None;
    }
    Some(config)
}

fn available(store: &Store) -> Option<Config> {
    if !store.configured_embeddings_allowed() {
        return None;
    }
    let config = settings(store.data_dir())?;
    store
        .active_embedding_generation()
        .ok()
        .flatten()?
        .matches_config(&config)
        .then_some(config)
}

pub(crate) fn ready(store: &Store) -> bool {
    available(store).is_some()
}

pub(crate) fn allow_index_query(hub: &Hub, conversation: &str) -> Option<QueryPermit> {
    let config = available(&hub.store)?;
    hub.memory_queue
        .allow_query_for_turn(conversation, config, |store, prior| {
            settings(store.data_dir()).as_ref() == Some(prior)
        })
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn catalog() -> Value {
        json!({
            "memoryEmbeddingSettings": {
                "enabled":true, "modelId":"index", "providerId":"office",
                "cliQueries":true, "cliEndpoint":"https://index.example.test/v1"
            },
            "aiProviders":{"activeProviderId":"chat", "providers":[
                {"id":"chat","baseUrl":"https://chat.example.test/v1","apiKey":"chat-only"},
                {"id":"office","baseUrl":"https://index.example.test/v1","apiKey":"index-only",
                    "embeddingModels":[{"id":"index","dimensions":32,"distance":"dot","normalized":true,
                     "queryPrefix":"search: ", "documentPrefix":"passage: "}]}
            ]}
        })
    }

    fn resolve(value: &Value) -> Option<Config> {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("settings.json"), value.to_string()).unwrap();
        settings(dir.path())
    }

    #[test]
    fn terminal_only_queries_the_selected_desktop_index_with_its_own_parameters() {
        let good = catalog();
        let r = resolve(&good).unwrap();
        assert_eq!(r.provider_id, "office");
        assert_eq!(r.model_id, "index");
        assert_eq!(r.api_key, "index-only");
        assert_eq!(r.dimensions, Some(32));
        assert_eq!(r.distance.as_deref(), Some("dot"));
        assert_eq!(r.normalized, Some(true));
        assert_eq!(r.query_prefix.as_deref(), Some("search: "));
        assert_eq!(r.document_prefix.as_deref(), Some("passage: "));
        for key in [
            "enabled",
            "cliQueries",
            "cliEndpoint",
            "modelId",
            "providerId",
        ] {
            let mut v = catalog();
            v["memoryEmbeddingSettings"]
                .as_object_mut()
                .unwrap()
                .remove(key);
            assert!(resolve(&v).is_none(), "{key}");
        }
        let mut v = catalog();
        v["aiProviders"]["providers"][1]["apiKey"] = Value::Null;
        assert!(resolve(&v).is_none());
        let mut v = catalog();
        v["aiProviders"]["providers"][1]["embeddingModels"][0]["enabled"] = false.into();
        assert!(resolve(&v).is_none());
        let mut v = catalog();
        v["aiProviders"]["providers"][1]["embeddingModels"][0]["dimensions"] = 0.into();
        assert!(resolve(&v).is_none());
        let mut v = catalog();
        v["aiProviders"]["providers"][0]["id"] = "office".into();
        assert!(resolve(&v).is_none());
        let mut v = catalog();
        v["aiProviders"]["providers"][1]["embeddingModels"][0]["distance"] = "unknown".into();
        assert!(resolve(&v).is_none());
        let mut v = catalog();
        let copy = v["aiProviders"]["providers"][1]["embeddingModels"][0].clone();
        v["aiProviders"]["providers"][1]["embeddingModels"]
            .as_array_mut()
            .unwrap()
            .push(copy);
        assert!(resolve(&v).is_none());
    }

    #[test]
    fn changing_gateways_or_loading_an_invalid_route_reverts_to_local_search() {
        let mut v = catalog();
        v["aiProviders"]["providers"][1]["baseUrl"] = "https://different.example.test/".into();
        assert!(resolve(&v).is_none());
        for (url, usable) in [
            ("http://127.0.0.1:8081/v1", true),
            ("http://[::1]:8090/v1", true),
            ("http://127.0.0.1.example.test/", false),
            ("http://remote.example.test", false),
            ("https://user:pass@example.test", false),
            ("https://example.test/?secret", false),
            ("file:///index", false),
            ("https://example.test/v1#other", false),
        ] {
            v["memoryEmbeddingSettings"]["cliEndpoint"] = url.into();
            v["aiProviders"]["providers"][1]["baseUrl"] = url.into();
            assert_eq!(resolve(&v).is_some(), usable, "{url}");
        }
        let tmp = tempfile::tempdir().unwrap();
        assert!(settings(tmp.path()).is_none());
        fs::write(tmp.path().join("settings.json"), "{").unwrap();
        assert!(settings(tmp.path()).is_none());
    }
}
