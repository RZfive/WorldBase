//! Runs unchanged group operations over an actual Elixir relay and original mTLS.
use super::{admitted, arrived, group_on};
use crate::acceptance::at;
use crate::testing::real::Lan;
use serde_json::json;
use worldbase_lan::channel::{PeerChannel, PeerRequest};

#[tokio::test]
#[ignore = "requires WORLD_BASE_RELAY_URL and WORLD_BASE_RELAY_TOKEN; real Elixir server"]
async fn original_groups_over_public_relay() {
    let url = std::env::var("WORLD_BASE_RELAY_URL").expect("relay URL");
    let token = std::env::var("WORLD_BASE_RELAY_TOKEN").expect("relay token");
    let lan = Lan::new();
    let alice = lan.instance("relay-alice").await;
    let bob = lan.instance("relay-bob").await;
    for node in [&alice, &bob] {
        let reply = node
            .channel()
            .dispatch(
                "lan.channel.configureRelay",
                json!({
                    "url":url, "token":token, "forceRelay":true
                }),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply["configured"], true);
        assert!(reply.get("token").is_none());
    }
    for node in [&alice, &bob] {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            loop {
                let status = node
                    .channel()
                    .dispatch("lan.channel.relayStatus", json!({}))
                    .await
                    .unwrap()
                    .unwrap();
                if status["connected"] == true && status["peerCount"].as_u64().unwrap_or(0) >= 1 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("relay did not connect"));
    }
    let profile = alice
        .send(PeerRequest::get(
            bob.id(),
            "https://127.0.0.1:1",
            "/api/online-groups/profile",
        ))
        .await
        .unwrap();
    assert_eq!(profile.status, 200);
    let group = group_on(
        &alice,
        json!({"name":"Original relay group","joinPolicy":"approval"}),
    )
    .await;
    admitted(&alice, &bob, &group, "研发").await;
    for (from, to, text) in [(&alice, &bob, "原协议公网消息"), (&bob, &alice, "双向确认")]
    {
        let result = from.call("sendMessage", json!([group, text])).await;
        assert_eq!(at(&result, "deliveryErrors"), &json!([]), "{result}");
        let received = arrived(to, &group, text).await;
        assert_eq!(received.sender_peer_id, from.id());
    }
    let payload = vec![b'z'; 6 * 1024 * 1024];
    let encoded = crate::text::encode_base64(&payload);
    let result = alice
        .call(
            "sendMessage",
            json!([group, "附件分帧", [{
                "name":"relay.bin", "mimeType":"application/octet-stream", "dataBase64":encoded
            }]]),
        )
        .await;
    assert_eq!(at(&result, "deliveryErrors"), &json!([]), "{result}");
    let received = arrived(&bob, &group, "附件分帧").await;
    assert_eq!(received.attachments[0].size, payload.len() as u64);
    bob.call("sync", json!([group])).await;
    // Relay adapters must never replace the stored LAN address.
    let pins = std::fs::read_to_string(alice.dir().join(worldbase_lan::channel::pins::PINS_FILE))
        .unwrap_or_default();
    assert!(
        !pins.contains("https://127.0.0.1:"),
        "proxy addresses polluted persistent pins"
    );
    // A relay must not make a replaced certificate trusted.
    bob.stop().await;
    bob.start_channel(0, &bob.dir().join("new-relay-identity"))
        .await;
    bob.channel()
        .dispatch(
            "lan.channel.configureRelay",
            json!({"url":url, "token":token, "forceRelay":true}),
        )
        .await
        .unwrap()
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let refused = alice
        .send(PeerRequest::get(
            bob.id(),
            "https://127.0.0.1:1",
            "/api/online-groups/profile",
        ))
        .await;
    assert!(
        matches!(
            refused,
            Err(worldbase_lan::channel::LanError::Untrusted { .. })
        ),
        "changed certificate was not refused: {refused:?}"
    );
    let retrusted = alice
        .channel()
        .retrust(&bob.id(), "https://127.0.0.1:1")
        .await
        .unwrap();
    assert!(matches!(
        retrusted,
        worldbase_lan::channel::api::RetrustOutcome::Replaced {
            at_known_address: false
        }
    ));
    assert_eq!(
        alice
            .send(PeerRequest::get(
                bob.id(),
                "https://127.0.0.1:1",
                "/api/online-groups/profile"
            ))
            .await
            .unwrap()
            .status,
        200
    );
    lan.close().await;
}
