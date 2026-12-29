//! The same OnlineGroups calls as the desktop on one side, the phone's
//! restricted RPC on the other. Only the outer relay is a test fixture. It
//! forwards opaque frames between two local sockets and has no group logic.
use super::*;
use axum::{
    extract::ws::{Message, WebSocket, WebSocketUpgrade},
    routing::get,
    Router,
};
use tokio::{
    net::TcpListener,
    sync::mpsc,
    task::JoinHandle,
    time::{sleep, timeout},
};

async fn send_json(socket: &mut WebSocket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn handshake(socket: &mut WebSocket) -> Value {
    send_json(
        socket,
        json!({"version":3,"nonce":uuid::Uuid::new_v4().to_string()}),
    )
    .await;
    let Message::Text(body) = socket.recv().await.unwrap().unwrap() else {
        panic!("missing authentication")
    };
    let hello: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(hello["type"], "auth");
    assert!(hello["certificate"].is_string());
    assert!(hello["signature"].is_string());
    hello["announcement"].clone()
}

async fn bridge(frame: Message, from: &mut WebSocket, to: &mut WebSocket) {
    if let Message::Text(body) = &frame {
        let cmd: Value = serde_json::from_str(body).unwrap();
        match cmd["type"].as_str() {
            Some("open") => {
                send_json(to, json!({"type":"incoming","stream":cmd["stream"]})).await;
                send_json(from, json!({"type":"opened","stream":cmd["stream"]})).await;
                return;
            }
            Some("ping") => {
                send_json(from, json!({"type":"pong"})).await;
                return;
            }
            Some("announce") => return,
            _ => {}
        }
    }
    to.send(frame).await.unwrap();
}

async fn relay() -> (String, JoinHandle<()>, JoinHandle<()>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let (join, mut clients) = mpsc::channel::<WebSocket>(2);
    let app = Router::new().route(
        "/v1/channel",
        get(move |upgrade: WebSocketUpgrade| {
            let join = join.clone();
            async move {
                upgrade.on_upgrade(move |socket| async move {
                    let _ = join.send(socket).await;
                })
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let link = tokio::spawn(async move {
        let mut a = clients.recv().await.unwrap();
        let mut b = clients.recv().await.unwrap();
        let (first, second) = tokio::join!(handshake(&mut a), handshake(&mut b));
        assert_ne!(first["instanceId"], second["instanceId"]);
        assert_ne!(first["certificate"], second["certificate"]);
        send_json(&mut a, json!({"type":"ready","peers":[second]})).await;
        send_json(&mut b, json!({"type":"ready","peers":[first]})).await;
        loop {
            tokio::select! {
                incoming=a.recv()=>if let Some(Ok(frame))=incoming {
                    bridge(frame,&mut a,&mut b).await;
                }else{break},
                incoming=b.recv()=>if let Some(Ok(frame))=incoming {
                    bridge(frame,&mut b,&mut a).await;
                }else{break},
            }
        }
    });
    (url, server, link)
}

async fn mobile(phone: &MobileGroups, action: &str, args: Value) -> Value {
    phone
        .call(json!({"action":action,"args":args}))
        .await
        .unwrap_or_else(|e| panic!("mobile {action}: {e:?}"))
}

async fn until(phone: &MobileGroups, why: &str, ready: impl Fn(&Value) -> bool) -> Value {
    timeout(Duration::from_secs(10), async {
        loop {
            let state = mobile(phone, "state", json!([])).await;
            if ready(&state) {
                return state;
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {why}"))
}

/// Desktop-only callback fixture. No model, program, or user data is used.
#[derive(Default)]
struct DesktopAssistant(
    std::sync::atomic::AtomicUsize,
    std::sync::atomic::AtomicUsize,
);

#[async_trait]
impl HostBridge for DesktopAssistant {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        use worldbase_lan::bridge::request;
        match kind {
            worldbase_lan::channel::task_link::HOST_LIST => {
                let mut rows = vec![
                    json!({"kind":"chat","title":"设计评审","id":"private-session","status":"running","actions":["steer","stop","run"],"prompt":"private prompt"}),
                ];
                if payload["shareTeam"] == true {
                    rows.push(json!({"kind":"team","id":"private-request","title":"确认材料","status":"waiting","review":"一次发送 · example.md","actions":["deny","approve"]}));
                }
                Ok(json!(rows))
            }
            worldbase_lan::channel::task_link::HOST_ROOMS => Ok(json!([{
                "id":"private-room","title":" 助手评审 ","count":2,"running":true,"context":"private"
            }])),
            worldbase_lan::channel::task_link::HOST_HISTORY => {
                assert_eq!(payload["id"], "private-room");
                Ok(
                    json!({"title":"助手评审","members":["策划","校对"],"running":true,
                    "messages":[{"member":"校对","text":"**修订意见**","args":"private"}],
                    "systemPrompt":"private","before":17}),
                )
            }
            worldbase_lan::channel::task_link::HOST_COMMAND => {
                if payload["kind"] == "team" {
                    assert_eq!(
                        payload,
                        json!({"kind":"team","id":"private-request","action":"approve","text":null})
                    );
                    return Ok(json!(true));
                }
                assert_eq!(
                    payload,
                    json!({"kind":"chat","id":"private-session","action":"steer","text":"补充一段结论"})
                );
                self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(json!(true))
            }
            request::RESOLVE_AGENT if payload["agentId"] == "reviewer" => {
                Ok(json!({"agent":{"id":"reviewer","name":"评审","description":"核对发布说明"}}))
            }
            request::RUN_AGENT if payload["agentId"] == "reviewer" => {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(json!({"text":"已核对发布说明"}))
            }
            _ => NoHost.request(kind, payload).await,
        }
    }
    async fn notify(&self, _event: &str, _payload: Value) {}
}

#[tokio::test]
async fn round_trip_desktop_invitation_messages_replies_and_receipts() {
    let root = std::env::temp_dir().join(format!("wb-relay-test-{}", uuid::Uuid::new_v4()));
    let phone = MobileGroups::with_store(Weak::new(), root.join("mobile"));
    let mut host = MobileGroups::with_store(Weak::new(), root.join("desktop"));
    let assistant = Arc::new(DesktopAssistant::default());
    host.host = assistant.clone();
    host.channel = Arc::new(Channel::new(host.discovery.clone()).with_task_host(assistant.clone()));
    let desktop = host.open().await.unwrap();
    desktop.set_host_facts("Desktop", env!("CARGO_PKG_VERSION"));
    desktop
        .dispatch("saveIdentity", json!([{"displayName":"桌面端"}]))
        .await
        .unwrap();
    host.update_announcement(desktop).unwrap();
    mobile(&phone, "saveIdentity", json!(["移动端"])).await;
    assert!(!phone.discovery.status().running);
    let phone_id = phone.open().await.unwrap().instance_id().to_string();
    let (url, server, bridge) = relay().await;
    // Only this private test hook permits ws:// on loopback.
    assert!(phone
        .call(json!({"action":"connectRelay","args":[url,"ignored"]}))
        .await
        .is_err());
    for service in [&host, &phone] {
        service
            .channel_call(
                "lan.channel.configureRelay",
                json!({
                    "url":url, "token":uuid::Uuid::new_v4().to_string(), "forceRelay":true
                }),
            )
            .await
            .unwrap();
    }
    let online = until(&phone, "authenticated peer", |s| {
        s["discovery"]["peers"][0]["link"] == "secure"
    })
    .await;
    assert_eq!(online["relay"]["forceRelay"], true);
    assert_eq!(online["discovery"]["peers"][0]["displayName"], "桌面端");
    let created = desktop
        .dispatch(
            "create",
            json!([{"name":"共同评审","joinPolicy":"invite-only"}]),
        )
        .await
        .unwrap();
    let id = &created["id"];
    desktop
        .dispatch("invite", json!([id, [phone_id]]))
        .await
        .unwrap();
    let pending = until(&phone, "invitation", |s| {
        s["inbox"][0]["status"] == "pending"
    })
    .await;
    assert!(pending["inbox"][0].get("inviteToken").is_none());
    mobile(
        &phone,
        "acceptInvitation",
        json!([pending["inbox"][0]["id"]]),
    )
    .await;
    let joined = until(&phone, "membership", |s| s["groups"][0]["id"] == *id).await;
    assert_eq!(joined["groups"][0]["members"].as_array().unwrap().len(), 2);
    let sent = desktop
        .dispatch(
            "sendMessage",
            json!([id,"## 请确认",[{
                "name":"check.md","mimeType":"text/markdown","dataBase64":"IyBvaw=="
            }]]),
        )
        .await
        .unwrap();
    assert_eq!(sent["deliveryErrors"], json!([]));
    let delivered = until(&phone, "desktop message", |s| {
        s["groups"][0]["messages"][0]["content"] == "## 请确认"
    })
    .await;
    let first = &delivered["groups"][0]["messages"][0];
    let file = mobile(
        &phone,
        "readAttachment",
        json!([id, first["attachments"][0]["id"]]),
    )
    .await;
    assert_eq!(file["dataBase64"], "IyBvaw==");
    mobile(&phone, "markMessagesRead", json!([id, [first["id"]]])).await;
    mobile(
        &phone,
        "setMessageReaction",
        json!([id, first["id"], "👍", true]),
    )
    .await;
    let response = mobile(
        &phone,
        "sendMessage",
        json!([id,"手机收到",[],{"replyTo":first["id"]}]),
    )
    .await;
    assert_eq!(response["deliveryErrors"], json!([]));
    timeout(Duration::from_secs(10), async {
        loop {
            let group = desktop.dispatch("getGroup", json!([id])).await.unwrap();
            let messages = &group["group"]["messages"];
            if messages[1]["content"] == "手机收到"
                && messages[0]["receipts"][0]["status"] == "read"
                && messages[0]["reactions"][0]["active"] == true
            {
                assert_eq!(messages[1]["senderPeerId"], phone_id);
                assert_eq!(messages[1]["replyTo"], first["id"]);
                break;
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("desktop did not receive the reply and receipt");
    mobile(&phone, "sync", json!([id])).await;
    let current = mobile(&phone, "getGroup", json!([id])).await;
    assert_eq!(current["group"]["messages"].as_array().unwrap().len(), 2);
    // Mobile uses only sendMessage; the shared Rust mention resolver
    // routes this to the owning desktop. Its user must approve before run.
    desktop
        .dispatch("addAgent", json!([id, "reviewer"]))
        .await
        .unwrap();
    until(&phone, "desktop assistant", |state| {
        state["groups"][0]["members"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["agentName"] == "评审")
    })
    .await;
    mobile(&phone, "sendMessage", json!([id, "@评审 请核对发布说明"])).await;
    let waiting = until(&phone, "owner approval", |s| {
        s["groups"][0]["delegations"][0]["status"] == "pending_owner_approval"
    })
    .await;
    let delegation = &waiting["groups"][0]["delegations"][0];
    assert_eq!(delegation["toOwnerPeerId"], desktop.instance_id());
    // The phone can see its own request before the relay has delivered
    // it to the owner. Both permission assertions need a real pending card.
    until(&host, "owner received the delegation", |s| {
        let card = &s["groups"][0]["delegations"][0];
        card["id"] == delegation["id"] && card["status"] == "pending_owner_approval"
    })
    .await;
    assert_eq!(assistant.0.load(std::sync::atomic::Ordering::SeqCst), 0);
    let approval = json!([id, delegation["id"], true]);
    assert!(phone
        .call(json!({"action":"decideDelegation","args":approval}))
        .await
        .is_err());
    desktop
        .dispatch("decideDelegation", approval)
        .await
        .unwrap();
    until(&phone, "the desktop assistant's reply", |s| {
        s["groups"][0]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| {
                m["kind"] == "agent"
                    && m["senderPeerId"] == desktop.instance_id()
                    && m["content"] == "已核对发布说明"
            })
    })
    .await;
    assert_eq!(assistant.0.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Membership confers zero task rights. The access grant confirms *this*
    // phone's displayed certificate and is a local-only desktop operation.
    let phone_code = &joined["discovery"]["local"]["safetyCode"];
    let host_code = &joined["discovery"]["peers"][0]["safetyCode"];
    assert!(phone_code.is_string() && host_code.is_string());
    let devices = mobile(&phone, "taskDevices", json!([])).await;
    assert_eq!(devices["localCode"], *phone_code);
    assert_eq!(devices["devices"][0]["safetyCode"], *host_code);
    assert_eq!(devices["devices"][0]["peerId"], desktop.instance_id());
    assert_eq!(devices["connected"], true);
    let phones = mobile(&host, "state", json!([])).await;
    assert_eq!(
        phones["discovery"]["peers"][0]["hostname"],
        "WorldBase Mobile"
    );
    let request = |request: Value| {
        json!({"action":"taskLink","args":[{
            "peerId":desktop.instance_id(), "safetyCode":host_code,"request":request
        }]})
    };
    let list = request(json!({"op":"list"}));
    assert!(phone.call(list.clone()).await.is_err());
    let grant = |control: bool| json!({"op":"grant","peerId":phone_id,"safetyCode":phone_code,"control":control});
    assert!(phone
        .channel
        .dispatch("lan.channel.taskAccess", grant(true))
        .await
        .is_none());
    let mut wrong = grant(false);
    wrong["safetyCode"] = json!("wrong device");
    assert!(host
        .channel
        .dispatch("lan.channel.taskAccess", wrong)
        .await
        .unwrap()
        .is_err());
    host.channel_call("lan.channel.taskAccess", grant(false))
        .await
        .unwrap();
    let readonly = phone.call(list.clone()).await.unwrap();
    assert_eq!(readonly["tasks"][0]["title"], "设计评审");
    assert_eq!(readonly["tasks"][0]["actions"], json!([]));
    assert!(!readonly.to_string().contains("private"));
    assert!(phone
        .call(request(
            json!({"op":"command","ticket":"invented","action":"stop"})
        ))
        .await
        .is_err());
    host.channel_call("lan.channel.taskAccess", grant(true))
        .await
        .unwrap();
    let rooms = request(json!({"op":"rooms"}));
    let capable = request(json!({"op":"listWithTeam"}));
    assert_eq!(
        phone.call(capable.clone()).await.unwrap()["tasks"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let mut consent = grant(true);
    consent["shareTeam"] = json!(true);
    host.channel_call("lan.channel.taskAccess", consent)
        .await
        .unwrap();
    let original = phone.call(list.clone()).await.unwrap();
    assert_eq!(original["shareTeam"], true);
    assert_eq!(original["tasks"].as_array().unwrap().len(), 1);
    let approvals = phone.call(capable.clone()).await.unwrap();
    assert!(!approvals.to_string().contains("private"));
    let item = &approvals["tasks"][1];
    assert_eq!(item["review"], "一次发送 · example.md");
    let approve = request(json!({"op":"command","ticket":item["ticket"],"action":"approve"}));
    assert_eq!(phone.call(approve.clone()).await.unwrap()["ok"], true);
    assert!(phone.call(approve).await.is_err());
    // Granting task control still grants no access to room history.
    assert!(phone.call(rooms.clone()).await.is_err());
    let mut share = grant(false);
    share["shareRooms"] = json!(true);
    host.channel_call("lan.channel.taskAccess", share)
        .await
        .unwrap();
    assert_eq!(phone.call(list.clone()).await.unwrap()["shareRooms"], true);
    let directory = phone.call(rooms.clone()).await.unwrap();
    assert!(!directory.to_string().contains("private"));
    let room = &directory["rooms"][0];
    assert_eq!(room["title"], "助手评审");
    let read = request(json!({"op":"room","ticket":room["ticket"]}));
    let page = phone.call(read.clone()).await.unwrap();
    assert_eq!(page["members"], json!(["策划", "校对"]));
    assert_eq!(page["messages"][0]["text"], "**修订意见**");
    assert_eq!(page["before"], 17);
    assert!(!page.to_string().contains("private"));
    assert!(phone
        .call(request(json!({"op":"room","ticket":"private-room"})))
        .await
        .is_err());
    assert!(phone
        .call(request(
            json!({"op":"room","ticket":room["ticket"],"before":-1})
        ))
        .await
        .is_err());
    assert!(phone
        .call(request(
            json!({"op":"command","ticket":room["ticket"],"action":"steer","text":"x"})
        ))
        .await
        .is_err());
    phone.call(rooms).await.unwrap();
    assert!(phone.call(read.clone()).await.is_err());
    host.channel_call("lan.channel.taskAccess", grant(true))
        .await
        .unwrap();
    assert!(phone.call(read).await.is_err());
    let tasks = phone.call(list.clone()).await.unwrap();
    assert_eq!(tasks["shareRooms"], false);
    assert_eq!(tasks["tasks"][0]["actions"], json!(["steer", "stop"]));
    assert!(!tasks.to_string().contains("private"));
    let steer = request(
        json!({"op":"command","ticket":tasks["tasks"][0]["ticket"],"action":"steer","text":"补充一段结论"}),
    );
    assert_eq!(phone.call(steer.clone()).await.unwrap()["ok"], true);
    assert!(phone.call(steer).await.is_err());
    assert_eq!(assistant.1.load(std::sync::atomic::Ordering::SeqCst), 1);
    host.channel_call("lan.channel.taskAccess", json!({"op":"revoke"}))
        .await
        .unwrap();
    assert!(phone.call(list.clone()).await.is_err());
    host.channel_call("lan.channel.taskAccess", grant(true))
        .await
        .unwrap();
    phone
        .call(request(json!({"op":"disconnect"})))
        .await
        .unwrap();
    assert!(phone.call(list).await.is_err());
    assert!(host
        .channel_call("lan.channel.taskAccess", json!({"op":"status"}))
        .await
        .unwrap()
        .is_null());
    mobile(&phone, "disconnectRelay", json!([])).await;
    let offline = mobile(&phone, "state", json!([])).await;
    assert_eq!(offline["relay"]["configured"], false);
    assert_eq!(offline["groups"][0]["messages"][1]["content"], "手机收到");
    server.abort();
    bridge.abort();
    for service in [&phone, &host] {
        service.open().await.unwrap().stop();
        service.channel.stop().await;
    }
    std::fs::remove_dir_all(root).unwrap();
}
