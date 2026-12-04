//! Original desktop group API against an Elixir-owned server group.
use super::arrived;
use crate::acceptance::at;
use crate::testing::real::Lan;
use serde_json::json;
use worldbase_lan::channel::{PeerChannel, PeerRequest};

#[tokio::test]
#[ignore = "requires running Elixir hosted server and a group created in its admin UI"]
async fn server_owned_group_offline_history_and_attachments() {
    let invite = std::env::var("WORLD_BASE_HOSTED_INVITE_URL").unwrap();
    let group_id = std::env::var("WORLD_BASE_HOSTED_GROUP_ID").unwrap();
    let run = crate::text::random_uuid();
    let online = format!("服务器群在线消息 {run}");
    let offline = format!("另一位成员离线期间的消息 {run}");
    let attachment_text = format!("服务器附件 {run}");
    let lan = Lan::new();
    let a = lan.instance("hosted-alice").await;
    let b = lan.instance("hosted-bob").await;
    for node in [&a, &b] {
        node.channel()
            .dispatch(
                "lan.channel.redeemInvite",
                json!({"link":invite,"groupId":group_id}),
            )
            .await
            .unwrap()
            .unwrap();
    }
    let server = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        loop {
            if let Some(peer) = a
                .channel()
                .peers()
                .iter()
                .find(|p| p.peer.capabilities.iter().any(|c| c == "hosted-groups-v1"))
            {
                break peer.peer.instance_id.clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("server announcement");
    let profile = a
        .send(PeerRequest::get(
            &server,
            "https://127.0.0.1:1",
            "/api/online-groups/profile",
        ))
        .await
        .unwrap();
    assert_eq!(profile.status, 200, "{profile:?}");
    for node in [&a, &b] {
        let joined = node
            .call("requestJoin", json!([server, group_id, "研发"]))
            .await;
        assert_eq!(at(&joined, "status"), "accepted", "{joined}");
        assert!(node.the_group(&group_id).hosted);
    }
    let sent = a.call("sendMessage", json!([group_id, &online])).await;
    assert_eq!(at(&sent, "deliveryErrors"), &json!([]), "{sent}");
    arrived(&b, &group_id, &online).await;
    b.stop().await;
    let sent = a.call("sendMessage", json!([group_id, &offline])).await;
    assert_eq!(at(&sent, "deliveryErrors"), &json!([]), "{sent}");
    b.start_channel(0, &b.dir()).await;
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            if b.channel()
                .peers()
                .iter()
                .any(|p| p.peer.instance_id == server)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    b.call("sync", json!([group_id])).await;
    arrived(&b, &group_id, &offline).await;
    let data = vec![77; 6 * 1024 * 1024];
    let result=a.call("sendMessage",json!([group_id,&attachment_text,[{"name":"hosted.bin","mimeType":"application/octet-stream","dataBase64":crate::text::encode_base64(&data)}]])).await;
    assert_eq!(at(&result, "deliveryErrors"), &json!([]), "{result}");
    for path in [
        format!("/api/online-groups/{group_id}/messages"),
        format!("/api/online-groups/{group_id}/MESSAGES"),
        format!(
            "/api/online-groups/{}/messages",
            group_id.replace('_', "%5F")
        ),
    ] {
        let forged = b
            .send(PeerRequest {
                peer_id: a.id(),
                base_url: a.origin(),
                method: "POST".into(),
                path,
                access_token: Some(b.the_group(&group_id).access_token),
                body: Some(json!({})),
                timeout_ms: Some(5000),
                sender_safety_code: None,
            })
            .await
            .unwrap();
        assert_eq!(forged.status, 403);
    }
    a.stop().await;
    b.call("sync", json!([group_id])).await;
    let message = arrived(&b, &group_id, &attachment_text).await;
    let file = b
        .call(
            "readAttachment",
            json!([group_id, message.attachments[0].id]),
        )
        .await;
    let encoded = at(&file, "dataBase64").as_str().expect("attachment bytes");
    let downloaded = crate::text::decode_base64(encoded);
    assert_eq!(downloaded.len(), data.len());
    assert_eq!(
        crate::text::sha256_hex(&downloaded),
        crate::text::sha256_hex(&data)
    );
    lan.close().await;
}
