use super::*;
use serde_json::json;

#[test]
fn desktop_is_authoritative_for_routes_keys_and_language_models() {
    let dir = tempfile::tempdir().unwrap();
    let settings = json!({"aiProviders":{
        "activeProviderId": "a", "enabledProviderIds": ["a", "b"],
        "providers": [
            {"id":"c", "models": ["disabled"], "apiKey":"disabled-key"},
            {"id":"a", "name":"shared", "apiKey":"new-key", "baseUrl":"https://example.test",
             "detectedApiProtocol":"openai-responses", "activeModel":"photo",
             "models":["photo", "text", {"name":"dual","contextWindow":2048}],
             "modelCapabilities":{
                "photo":{"imageGeneration":true},
                "dual":{"languageModel":true,"imageEditing":true,"persistentReasoning":true}
             },
             "modelCalibrations":{"text":{"contextWindow":8000,"maxOutputTokens":6000,"pricing":{"inputPerMillion":1.75}}},
             "enableThinking":true, "temperature":0.9},
            {"id":"b","models":["missing-key"]}
        ]
    }});
    let path = dir.path().join("settings.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let synced = ProvidersConfig {
        providers: vec![entry(
            "b",
            "openai-chat",
            String::new(),
            "stale".into(),
            "text".into(),
        )],
        active_provider_id: Some("b".into()),
    };
    let parsed = desktop::read(dir.path(), &synced, false).unwrap().unwrap();
    assert_eq!(parsed.active_provider_id.as_deref(), Some("a"));
    assert_eq!(parsed.providers.len(), 2);
    let provider = &parsed.providers[0];
    assert_eq!(provider.api_key, "new-key");
    assert_eq!(provider.api_protocol, "openai-responses");
    assert_eq!(provider.active_model, "text");
    assert!(provider.enable_thinking);
    assert_eq!(provider.temperature, Some(0.9));
    assert_eq!(provider.models[0].input_price, 1.75);
    assert_eq!(provider.models[0].context_window_tokens, Some(8_000));
    assert_eq!(provider.models[0].max_output_tokens, Some(6_000));
    assert_eq!(provider.models[1].max_output_tokens, None);
    assert_eq!(provider.models[1].context_window_tokens, Some(2_048));
    assert!(provider.models[1].persistent_reasoning && provider.models[1].image_editing);
    assert!(!usable(&parsed.providers[1]));
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        settings.to_string()
    );
    std::fs::write(&path, r#"{"aiProviders":{"providers":[]}}"#).unwrap();
    assert!(desktop::read(dir.path(), &synced, false)
        .unwrap()
        .unwrap()
        .providers
        .is_empty());
}

#[test]
fn missing_credentials_or_removed_preference_never_silently_reroutes() {
    let mut catalog = Catalog {
        external: None,
        local: Local::default(),
        entries: vec![
            (
                entry(
                    "a",
                    "openai-chat",
                    String::new(),
                    String::new(),
                    "text".into(),
                ),
                "桌面端",
            ),
            (
                entry(
                    "b",
                    "anthropic",
                    String::new(),
                    "key".into(),
                    "other".into(),
                ),
                "CLI",
            ),
        ],
    };
    assert!(catalog.choose(None, None).is_err());
    catalog.local.select(Some("deleted".into()), None);
    assert!(catalog.choose(None, None).is_err());
    let explicit = catalog.choose(Some("b"), Some("override")).unwrap();
    assert_eq!(explicit.model, "override");
    assert_eq!(explicit.source, "CLI");
    assert!(catalog.choose(Some("b"), Some("\x1b[2J")).is_err());
    assert!(!catalog.display().contains("key"));
}

#[test]
fn malformed_credentials_or_endpoint_never_persist() {
    let mut catalog = Catalog {
        external: None,
        local: Local::default(),
        entries: vec![],
    };
    for (url, key) in [
        ("https://secret@example.test", "api-key"),
        ("https://example.test/?key=foo", "api-key"),
        ("ftp://example.test", "api-key"),
        ("", "two\nlines"),
        ("", " "),
    ] {
        assert!(add(
            &mut catalog,
            "p".into(),
            "m".into(),
            "openai-chat".into(),
            url.into(),
            false,
            || Ok(key.into())
        )
        .is_err());
    }
    assert!(catalog.local.providers.is_empty());
}

#[test]
fn media_preparation_excludes_disabled_or_empty_keys_and_refuses_demo_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let load = |key| {
        std::fs::write(
            &path,
            json!({"aiProviders":{
                "activeProviderId":"mixed", "enabledProviderIds":["mixed","keyless"],
                "providers":[
                    {"id":"disabled","apiKey":"ignored","models":["dall-e-3"]},
                    {"id":"keyless","models":["gpt-image-1"]},
                    {"id":"mixed","apiKey":key,"models":["text","media","gpt-image-1"],
                        "modelCapabilities":{"media":{"imageGeneration":true}}}
                ]
            }})
            .to_string(),
        )
        .unwrap();
        let cfg = desktop::read(dir.path(), &ProvidersConfig::default(), true)
            .unwrap()
            .unwrap();
        Catalog {
            external: None,
            entries: cfg.providers.into_iter().map(|p| (p, "桌面端")).collect(),
            local: Local::default(),
        }
        .media_config()
    };
    assert!(load("").is_err());
    let cfg = load("fresh").unwrap();
    assert_eq!(cfg.providers.len(), 1);
    let p = &cfg.providers[0];
    assert_eq!(p.id, "mixed");
    assert_eq!(p.active_model, "text");
    assert!(!p.models[0].image_generation);
    assert!(p.models[1].image_generation);
    assert!(p.models[2].image_editing);
}

#[test]
fn effort_picker_respects_desktop_capabilities_in_canonical_order() {
    let dir = tempfile::tempdir().unwrap();
    let settings = json!({"aiProviders": {"providers": [
        {"id": "work", "modelCapabilities": {
            "a": {"reasoningEfforts": ["high", "persistent", "low", "medium"], "allowedReasoningEfforts": ["high", "low", "max"]},
            "b": {"reasoningEfforts": ["medium"], "allowedReasoningEfforts": ["max"]},
            "c": {"allowedReasoningEfforts": ["none", "minimal"]},
        }}
    ]}});
    std::fs::write(dir.path().join("settings.json"), settings.to_string()).unwrap();
    let levels = |model| desktop::efforts(dir.path(), "work", model).unwrap();
    assert_eq!(levels("a"), ["low", "high"]);
    assert_eq!(levels("b"), ["medium"]);
    assert_eq!(levels("c"), ["none", "minimal"]);
    assert_eq!(levels("other"), EFFORTS);
    assert_eq!(desktop::efforts(dir.path(), "other", "a").unwrap(), EFFORTS);
}
