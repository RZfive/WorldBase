use super::*;
use crate::{tests::read_http_request, McpManager, McpServerConfig};
use tokio::{io::AsyncWriteExt, net::TcpListener, task::JoinHandle};

const URI: &str = "skill://org/review/SKILL.md";
const GUIDE: &str = "skill://org/review/refs/guide.md";
const ON_DEMAND: &str = "github://org/project/review/SKILL.md";
const TEXT: &str = "---\r\nname: review\r\ndescription: 检查文档\r\nmetadata:\r\n  source: docs\r\n---\r\nRead refs/guide.md";
const REFERENCE: &str = "核对版本。";

fn file(uri: &str, text: &str) -> Value {
    json!({"uri":uri, "digest":format!("sha256:{:x}", Sha256::digest(text)), "size":text.len()})
}

fn entry() -> Value {
    json!({
        "uri": URI,
        "frontmatter": {"name":"review","description":"检查文档","metadata":{"source":"docs"}},
        "resources": [file(URI, TEXT),file(GUIDE, REFERENCE)]
    })
}

fn dynamic(uri: &str) -> Value {
    let mut skill = entry();
    skill["uri"] = json!(uri);
    skill["resources"] = json!("dynamic");
    skill
}

#[test]
fn identity_is_server_and_exact_uri_and_revision_covers_all_files() {
    let original = Skill::parse("来源:1", &entry()).unwrap().summary;
    assert_eq!(
        parse_skill_id(&original.id),
        Some(("来源:1".into(), URI.into()))
    );
    assert_ne!(
        original.id,
        Skill::parse("来源:2", &entry()).unwrap().summary.id
    );
    assert_eq!(skill_id("a", URI), format!("mcp-skill:61:{URI}"));
    let mut unicode = dynamic("https://example.org:8080/%E8%AF%84%E5%AE%A1/SKILL.md");
    unicode["frontmatter"]["name"] = json!("评审");
    assert!(Skill::parse("docs", &unicode).is_ok());
    for bad in [
        "mcp-skill:6A:",
        "mcp-skill:6:skill://test/SKILL.md",
        "local",
        "mcp-skill:gg:xyz",
        "mcp-skill:ff:skill://docs/SKILL.md",
        "mcp-skill:61:skill://../SKILL.md",
    ] {
        assert_eq!(parse_skill_id(bad), None);
    }
    let revision = |value: &Value| Skill::parse("来源:1", value).unwrap().summary.revision;
    let mut reordered = entry();
    reordered["resources"].as_array_mut().unwrap().reverse();
    assert_eq!(revision(&reordered), original.revision);
    reordered["resources"][0] = file(GUIDE, "changed");
    assert_ne!(revision(&reordered), original.revision);
    let mut metadata = entry();
    metadata["frontmatter"]["metadata"]["source"] = json!("other");
    assert_ne!(revision(&metadata), original.revision);
}

#[test]
fn rejects_invalid_manifests_and_escaped_paths() {
    let mut invalid = entry();
    for files in [
        Value::Null,
        json!("unknown"),
        json!([file(GUIDE, REFERENCE)]),
        json!([file(URI, TEXT), file(URI, TEXT)]),
        json!([file(URI, TEXT), file("skill://org/reviewer/other", "")]),
    ] {
        invalid["resources"] = files;
        assert!(Skill::parse("docs", &invalid).is_err());
    }
    for path in [
        "../x",
        "/root",
        "..%2fsecret",
        "a/./b",
        "a/%2e./b",
        "a/%252e%252e/b",
        "a\\b",
        "file://etc/passwd",
        "x%00",
        "x?query",
        "x#fragment",
    ] {
        assert!(check_path(path).is_err(), "{path}");
    }
    let mut invalid = entry();
    invalid["resources"][0]["digest"] = json!("sha256:abc");
    assert!(Skill::parse("docs", &invalid).is_err());
    invalid = entry();
    invalid["resources"][0]["size"] = json!(MAX_BYTES - REFERENCE.len() as u64);
    assert!(Skill::parse("docs", &invalid).is_ok());
    invalid["resources"][0]["size"] = json!(MAX_BYTES);
    assert!(Skill::parse("docs", &invalid).is_err());
    invalid["resources"] = json!(vec![file(URI, TEXT); MAX_FILES + 1]);
    assert!(Skill::parse("docs", &invalid).is_err());
    invalid = entry();
    invalid["frontmatter"]["name"] = json!("hidden");
    assert!(Skill::parse("docs", &invalid).is_err());
}

#[test]
fn verifies_raw_bytes_and_complete_yaml_before_returning_any_instructions() {
    let skill = Skill::parse("docs", &entry()).unwrap();
    let verify = |response| skill.verify(URI, ENTRY_FILE, response);
    assert_eq!(
        verify(json!({"contents":[{"uri":URI,"text":TEXT}]})).unwrap(),
        TEXT
    );
    for invalid in [
        json!(false),
        json!({"contents":[{"uri":GUIDE,"text":TEXT}]}),
        json!({"contents":[{"uri":URI,"text":TEXT},{"uri":URI,"text":TEXT}]}),
        json!({"contents":[{"uri":URI,"text":TEXT,"blob":""}]}),
        json!({"contents":[{"uri":URI,"text":"too short"}]}),
        json!({"contents":[{"uri":URI,"text":TEXT.replace("Read","Edit")}]}),
    ] {
        assert!(verify(invalid).is_err());
    }
    let mut mismatch = entry();
    mismatch["frontmatter"]["metadata"]["source"] = json!("other");
    let skill = Skill::parse("docs", &mismatch).unwrap();
    assert!(skill
        .verify(
            URI,
            ENTRY_FILE,
            json!({"contents":[{"uri":URI,"text":TEXT}]})
        )
        .is_err());

    let generated = Skill::parse("docs", &dynamic(URI)).unwrap();
    assert!(generated.summary.dynamic);
    assert!(generated.summary.revision.is_empty());
    assert!(generated
        .verify(
            URI,
            ENTRY_FILE,
            json!({"contents":[{"uri":URI,"text":"No header"}]})
        )
        .is_err());
    generated.dynamic_bytes.store(MAX_BYTES, Ordering::Relaxed);
    assert!(generated
        .verify(
            URI,
            ENTRY_FILE,
            json!({"contents":[{"uri":URI,"text":TEXT}]})
        )
        .is_err());
}

fn handshake() -> Value {
    json!({"protocolVersion":"2025-11-25","capabilities":{"resources":{},"extensions":{(EXTENSION):{}}}})
}

// A strict RPC transcript detects eager reads, accidental calls to servers
// without an extension, paging bugs and use of the wrong resource URI.
async fn serve(steps: Vec<(&'static str, Value)>) -> (McpServerConfig, JoinHandle<Vec<Value>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let mut requests = Vec::new();
        for (expected, result) in steps {
            let (mut socket, _) =
                tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
            let request = read_http_request(&mut socket).await;
            let (headers, payload) = request.split_once("\r\n\r\n").unwrap();
            let request: Value = serde_json::from_str(payload).unwrap();
            assert_eq!(request["method"], expected);
            if expected != "initialize" {
                assert!(headers
                    .to_lowercase()
                    .contains("mcp-protocol-version: 2025-11-25"));
            }
            let body = json!({"jsonrpc":"2.0","id":request["id"],"result":result}).to_string();
            let response = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",body.len(),body);
            socket.write_all(response.as_bytes()).await.unwrap();
            requests.push(request["params"].clone());
        }
        requests
    });
    let config = serde_json::from_value(json!({"name":"docs","transport":"http","target":format!("http://{address}"),"timeoutMs":1500})).unwrap();
    (config, task)
}

#[tokio::test]
async fn chat_discovers_pages_on_first_connect_and_only_reads_selected_files() {
    let (config, server) = serve(vec![
        ("initialize", handshake()),
        ("notifications/initialized", json!({})),
        (
            "skills/list",
            json!({"skills":[entry()],"nextCursor":"page2"}),
        ),
        (
            "skills/list",
            json!({"skills":[dynamic("skill://team/review/SKILL.md")]}),
        ),
        ("tools/list", json!({"tools":[{"name":"check"}]})),
        (
            "resources/read",
            json!({"contents":[{"uri":URI,"text":TEXT}]}),
        ),
        (
            "resources/read",
            json!({"contents":[{"uri":GUIDE,"blob":STANDARD.encode(REFERENCE)}]}),
        ),
        ("skills/get", json!({"skill":dynamic(ON_DEMAND)})),
        ("tools/list", json!({"tools":[]})),
        (
            "resources/read",
            json!({"contents":[{"uri":ON_DEMAND,"text":TEXT}]}),
        ),
        ("skills/list", json!({"skills":[]})),
        ("tools/list", json!({"tools":[]})),
        ("resources/list", json!({"resources":[]})),
        ("prompts/list", json!({"prompts":[]})),
    ])
    .await;
    let manager = McpManager::default();
    manager.configure(vec![config]).await;
    assert!(manager.skills_for(None).await.is_empty());
    assert_eq!(manager.list_tools().await[0].name, "check");
    let snapshot = manager.state_snapshot().await.servers.remove(0);
    assert!(snapshot.capabilities.skills);
    assert_eq!(snapshot.skills.len(), 2);
    assert!(snapshot.skills_error.is_none());
    let skill = &snapshot.skills[0];
    assert_eq!(skill.name, snapshot.skills[1].name);
    assert_ne!(skill.id, snapshot.skills[1].id);
    assert_eq!(skill.files[1].relative_path, "refs/guide.md");
    assert!(manager.skills_for(Some(&BTreeSet::new())).await.is_empty());
    assert_eq!(
        manager
            .skills_for(Some(&BTreeSet::from(["docs".to_owned()])))
            .await
            .len(),
        2
    );
    assert!(manager
        .read_skill_file("docs", URI, "unlisted")
        .await
        .is_err());
    assert!(manager
        .read_skill_file_at("docs", URI, ENTRY_FILE, "old")
        .await
        .is_err());
    assert_eq!(
        manager
            .read_skill_file_at("docs", URI, ENTRY_FILE, &skill.revision)
            .await
            .unwrap(),
        TEXT
    );
    assert_eq!(
        manager
            .read_skill_file("docs", URI, "refs/guide.md")
            .await
            .unwrap(),
        REFERENCE
    );
    assert!(manager.get_skill("docs", ON_DEMAND).await.unwrap().dynamic);
    let allowed = BTreeSet::from(["docs".into()]);
    manager.list_tools_for(Some(&allowed)).await;
    assert_eq!(manager.skills_for(Some(&allowed)).await.len(), 3);
    assert_eq!(
        manager
            .read_skill_file("docs", ON_DEMAND, ENTRY_FILE)
            .await
            .unwrap(),
        TEXT
    );
    assert!(manager
        .refresh_server("docs")
        .await
        .unwrap()
        .skills
        .is_empty());
    assert!(manager
        .read_skill_file("docs", ON_DEMAND, ENTRY_FILE)
        .await
        .is_err());
    let params = server.await.unwrap();
    assert_eq!(
        params[0]["capabilities"]["extensions"][EXTENSION],
        json!({})
    );
    assert_eq!(params[3], json!({"cursor":"page2"}));
    assert_eq!(params[5], json!({"uri":URI}));
    assert_eq!(params[6], json!({"uri":GUIDE}));
    assert_eq!(params[7], json!({"uri":ON_DEMAND}));
}

#[tokio::test]
async fn discovery_errors_are_local_and_disconnect_discards_manifests() {
    let (config, server) = serve(vec![
        ("initialize", handshake()),
        ("notifications/initialized", json!({})),
        ("skills/list", json!({"skills":[{},entry()]})),
        ("tools/list", json!({"tools":[{"name":"check"}]})),
        ("resources/list", json!({"resources":[]})),
        ("prompts/list", json!({"prompts":[]})),
        ("skills/get", json!({"skill":dynamic(URI)})),
        ("initialize", handshake()),
        ("notifications/initialized", json!({})),
        ("skills/list", json!({"skills":[],"nextCursor":"again"})),
        ("skills/list", json!({"skills":[],"nextCursor":"again"})),
        ("tools/list", json!({"tools":[{"name":"check"}]})),
    ])
    .await;
    let manager = McpManager::default();
    manager.configure(vec![config.clone()]).await;
    let snapshot = manager.refresh_enabled().await.servers.remove(0);
    assert_eq!(snapshot.status, "connected");
    assert_eq!(snapshot.tools.len(), 1);
    assert_eq!(snapshot.skills.len(), 1);
    assert!(snapshot.skills_error.is_some());
    assert!(manager.get_skill("docs", ON_DEMAND).await.is_err());
    let disconnected = manager.disconnect_server("docs").await.unwrap();
    assert!(disconnected.skills.is_empty());
    assert!(!disconnected.capabilities.skills);
    assert!(manager
        .read_skill_file("docs", URI, ENTRY_FILE)
        .await
        .is_err());
    assert_eq!(manager.list_tools().await[0].name, "check");
    let snapshot = manager.state_snapshot().await.servers.remove(0);
    assert!(snapshot.skills_error.unwrap().contains("cursor"));
    assert!(snapshot.skills.is_empty());
    manager
        .configure(vec![McpServerConfig {
            enabled: false,
            ..config
        }])
        .await;
    assert!(manager.get_skill("docs", URI).await.is_err());
    assert!(manager.skills_for(None).await.is_empty());
    server.await.unwrap();
}

#[tokio::test]
async fn requires_both_declarations_and_never_infers_skills_from_resource_scheme() {
    for capabilities in [
        json!({"resources":{}}),
        json!({"extensions":{(EXTENSION):{}}}),
    ] {
        let (config, server) = serve(vec![
            (
                "initialize",
                json!({"protocolVersion":"2025-11-25","capabilities":capabilities}),
            ),
            ("notifications/initialized", json!({})),
            ("tools/list", json!({"tools":[]})),
            (
                "resources/list",
                json!({"resources":[{"uri":URI,"name":"review"}]}),
            ),
            ("prompts/list", json!({"prompts":[]})),
        ])
        .await;
        let manager = McpManager::default();
        manager.configure(vec![config]).await;
        let snapshot = manager.refresh_server("docs").await.unwrap();
        assert_eq!(snapshot.resources.len(), 1);
        assert!(snapshot.skills.is_empty());
        assert!(!snapshot.capabilities.skills);
        assert!(manager.get_skill("docs", URI).await.is_err());
        server.await.unwrap();
    }
}

#[test]
fn sse_boundaries_preserve_multibyte_content_across_arbitrary_chunks() {
    let mut pending = Vec::new();
    let mut cursor = 0;
    let mut events = Vec::new();
    for byte in "data: 你好\r\n\r\ndata: World\n\n".bytes() {
        pending.push(byte);
        if let Some((index, length)) = crate::sse_event_boundary(&pending, &mut cursor) {
            events.push(String::from_utf8(pending[..index].to_vec()).unwrap());
            pending.drain(..index + length);
        }
    }
    assert_eq!(events, ["data: 你好", "data: World"]);
    assert!(pending.is_empty());
}

#[tokio::test]
async fn stale_in_flight_skill_read_cannot_outlive_disconnect() {
    let (config, server) = serve(vec![
        ("initialize", handshake()),
        ("notifications/initialized", json!({})),
        ("skills/list", json!({"skills":[entry()]})),
        ("tools/list", json!({"tools":[]})),
        (
            "resources/read",
            json!({"contents":[{"uri":URI,"text":TEXT}]}),
        ),
    ])
    .await;
    let manager = McpManager::default();
    manager.configure(vec![config]).await;
    manager.list_tools().await;
    let read = manager.read_skill_file("docs", URI, ENTRY_FILE);
    tokio::pin!(read);
    // Poll until the transport has started a request, then replace the slot.
    // On this single-threaded runtime the server cannot answer in between.
    assert!(futures::poll!(&mut read).is_pending());
    manager.disconnect_server("docs").await.unwrap();
    assert!(read.await.unwrap_err().to_string().contains("disconnected"));
    assert!(manager.skills_for(None).await.is_empty());
    server.await.unwrap();
}

#[tokio::test]
async fn modern_http_uses_stateless_metadata_headers_and_verified_skill_reads() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let valid = json!({
            "name":"check",
            "inputSchema":{"type":"object","properties":{
                "settings":{"type":"object","properties":{
                    "region":{"type":"string","x-mcp-header":"Region"},
                    "count":{"type":"integer","x-mcp-header":"Count"}
                }}
            }}
        });
        let bad = json!({"name":"bad","inputSchema":{"properties":{
            "value":{"type":"number","x-mcp-header":"bad"}
        }}});
        let steps = [
            (
                "initialize",
                json!({"code":-32020,"message":"Missing protocol header"}),
            ),
            (
                "server/discover",
                json!({"resultType":"complete", "supportedVersions":["2026-07-28"],
                "capabilities":{"extensions":{(EXTENSION):{}},"tools":{},"resources":{},"prompts":{}}}),
            ),
            ("skills/list", json!({"skills":[entry()]})),
            ("tools/list", json!({"tools":[valid,bad]})),
            ("resources/list", json!({"resources":[]})),
            ("prompts/list", json!({"prompts":[]})),
            ("skills/get", json!({"skill":dynamic(ON_DEMAND)})),
            (
                "resources/read",
                json!({"contents":[{"uri":URI,"text":TEXT}]}),
            ),
            ("tools/call", json!({"content":[]})),
            ("prompts/get", json!({"messages":[]})),
        ];
        for (method, result) in steps {
            let (mut socket, _) =
                tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
            let request = read_http_request(&mut socket).await;
            let (headers, body) = request.split_once("\r\n\r\n").unwrap();
            let request: Value = serde_json::from_str(body).unwrap();
            assert_eq!(request["method"], method);
            let params = &request["params"];
            let mut response = json!({"jsonrpc":"2.0", "id":request["id"]});
            let status = if method == "initialize" {
                assert!(params.get("_meta").is_none());
                response["error"] = result;
                "400 Bad Request"
            } else {
                let meta = &params["_meta"];
                assert_eq!(
                    meta["io.modelcontextprotocol/protocolVersion"],
                    "2026-07-28"
                );
                assert_eq!(
                    meta["io.modelcontextprotocol/clientCapabilities"]["extensions"][EXTENSION],
                    json!({})
                );
                assert_eq!(
                    meta["io.modelcontextprotocol/clientInfo"]["name"],
                    "worldbase-harness"
                );
                assert!(headers.contains("mcp-protocol-version: 2026-07-28"));
                assert!(headers.contains(&format!("mcp-method: {method}")));
                assert!(!headers.contains("mcp-session-id:"));
                match method {
                    "resources/read" => assert!(headers.contains(&format!("mcp-name: {URI}"))),
                    "tools/call" => {
                        assert!(headers.contains("mcp-name: check"));
                        assert!(headers.contains("mcp-param-region: =?base64?5YyX5Lqs?="));
                        assert!(!headers.contains("mcp-param-count"));
                    }
                    "prompts/get" => {
                        assert!(headers.contains("mcp-name: =?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?="))
                    }
                    _ => assert!(!headers.contains("mcp-name:")),
                }
                response["result"] = result;
                "200 OK"
            };
            let body = response.to_string();
            // A proxy-supplied session header must not attach state to modern calls.
            let response = format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\nmcp-session-id: ignore\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",body.len(),body);
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });
    let manager = McpManager::default();
    let config = serde_json::from_value(json!({"name":"docs","transport":"http","target":format!("http://{address}"),"timeoutMs":1500})).unwrap();
    manager.configure(vec![config]).await;
    let snapshot = manager.refresh_server("docs").await.unwrap();
    assert_eq!(snapshot.status, "connected", "{:?}", snapshot.error);
    assert_eq!(snapshot.skills[0].uri, URI);
    assert_eq!(snapshot.tools.len(), 1);
    assert!(manager.get_skill("docs", ON_DEMAND).await.unwrap().dynamic);
    assert_eq!(
        manager
            .read_skill_file("docs", URI, ENTRY_FILE)
            .await
            .unwrap(),
        TEXT
    );
    assert!(manager.call_tool("docs", "bad", json!({})).await.is_err());
    manager
        .call_tool(
            "docs",
            "check",
            json!({"settings":{"region":"北京","count":null}}),
        )
        .await
        .unwrap();
    manager
        .get_prompt("docs", "=?base64?literal?=", json!({}))
        .await
        .unwrap();
    server.await.unwrap();
}

#[tokio::test]
async fn no_discovery_after_auth_or_server_errors() {
    for status in [401, 403, 429, 500] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = read_http_request(&mut socket).await;
            let body = json!({"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"rejected"}})
                .to_string();
            socket.write_all(format!("HTTP/1.1 {status} Failed\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",body.len(),body).as_bytes()).await.unwrap();
        });
        let manager = McpManager::default();
        manager
            .configure(vec![serde_json::from_value(
                json!({"name":"docs","transport":"http","target":format!("http://{address}")}),
            )
            .unwrap()])
            .await;
        let snapshot = manager.refresh_server("docs").await.unwrap();
        assert_eq!(snapshot.status, "error");
        let error = snapshot.error.unwrap();
        assert!(
            error.contains(&status.to_string()) && !error.contains("server/discover"),
            "{error}"
        );
        task.await.unwrap();
    }
}

#[tokio::test]
async fn unsupported_discovery_version_never_appears_connected() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        for id in 1..=2 {
            let (mut socket, _) =
                tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
            let _ = read_http_request(&mut socket).await;
            let body = if id == 1 {
                json!({"id":id,"jsonrpc":"2.0","error":{"code":-32601,"message":"method not found"}})
            } else {
                json!({"id":id,"jsonrpc":"2.0","result":{"supportedVersions":["2027-01-01"], "capabilities":{}}})
            }.to_string();
            socket.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",body.len(),body).as_bytes()).await.unwrap();
        }
    });
    let manager = McpManager::default();
    manager
        .configure(vec![serde_json::from_value(
            json!({"name":"docs","transport":"http","target":format!("http://{address}")}),
        )
        .unwrap()])
        .await;
    let snapshot = manager.refresh_server("docs").await.unwrap();
    assert_eq!(snapshot.status, "error");
    assert!(snapshot
        .error
        .unwrap()
        .contains("does not support 2026-07-28"));
    assert!(snapshot.skills.is_empty());
    task.await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn modern_stdio_handles_missing_metadata_rejection_without_legacy_notifications() {
    let mut script = String::new();
    for (method, body) in [
        (
            "initialize",
            json!({"id":1,"jsonrpc":"2.0","error":{"code":-32602,"message":"missing _meta"}}),
        ),
        (
            "server/discover",
            json!({"id":2,"jsonrpc":"2.0","result":{"supportedVersions":["2026-07-28"],"capabilities":handshake()["capabilities"]}}),
        ),
        (
            "skills/list",
            json!({"id":3,"jsonrpc":"2.0","result":{"skills":[entry()]}}),
        ),
        (
            "resources/read",
            json!({"id":4,"jsonrpc":"2.0","result":{"contents":[{"uri":URI,"text":TEXT}]}}),
        ),
    ] {
        script.push_str(&format!(
            "IFS= read -r line || exit 1\ncase \"$line\" in *'{method}'*) ;; *) exit 2 ;; esac\n"
        ));
        if method != "initialize" {
            script.push_str("case \"$line\" in *'io.modelcontextprotocol/protocolVersion\":\"2026-07-28'*) ;; *) exit 3 ;; esac\n");
        }
        script.push_str(&format!("printf '%s\\n' '{body}'\n"));
    }
    let manager = McpManager::default();
    manager
        .configure(vec![serde_json::from_value(
            json!({"name":"docs","transport":"stdio","target":"/bin/sh","args":["-c",script]}),
        )
        .unwrap()])
        .await;
    assert!(manager.list_tools().await.is_empty());
    assert_eq!(
        manager
            .read_skill_file("docs", URI, ENTRY_FILE)
            .await
            .unwrap(),
        TEXT
    );
}
