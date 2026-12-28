use super::super::{BrowserTasks, HostBridge, HOST_LIST};
use super::*;
use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};

#[derive(Default)]
struct Desktop {
    calls: Mutex<Vec<Value>>,
    delay: Option<(tokio::sync::Notify, tokio::sync::Notify)>,
}
#[async_trait::async_trait]
impl HostBridge for Desktop {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        if kind == HOST_LIST {
            return Ok(
                json!([{"kind":"chat","id":"private-run","title":"same","status":"running","actions":["steer","stop"]}]),
            );
        }
        assert_eq!(kind, HOST_WEB_CHAT);
        util::lock(&self.calls).push(payload.clone());
        let row = json!({"id":"local-conversation","title":"same","status":"running","streamId":"private-run","secret":"never"});
        match payload["op"].as_str() {
            Some("catalog") => Ok(
                json!({"chats":[row,{"id":"second","title":"same","status":"idle"}],"truncated":false}),
            ),
            Some("read") => {
                if let Some((started, finished)) = &self.delay {
                    started.notify_one();
                    finished.notified().await;
                }
                let active = payload["id"] == "local-conversation";
                Ok(
                    json!({"status":if active {"running"}else{"completed"},"revision":"a".repeat(64),
                    "writable":true,"messages":[{"index":0,"offset":0,"role":"user","text":"question","thinking":"never"},
                       {"index":1,"offset":0,"role":"assistant","text":"answer","toolCalls":["never"]}]}),
                )
            }
            Some("send") => Ok(
                json!({"id":payload["id"].as_str().unwrap_or("created"),"title":"new","status":"running"}),
            ),
            _ => panic!(),
        }
    }
    async fn notify(&self, _: &str, _: Value) {}
}
fn tab(host: &Arc<Desktop>) -> BrowserTasks {
    BrowserTasks::new(
        host.clone(),
        Uuid::new_v4(),
        "code".into(),
        SystemTime::now() + Duration::from_secs(60),
    )
}

#[tokio::test]
async fn browser_conversations_require_separate_consent_and_are_scoped_to_one_tab() {
    let host = Arc::new(Desktop::default());
    let tasks = tab(&host);
    let catalog = json!({"op":"conversations"});
    assert!(tasks.answer(json!({"op":"list"})).await["result"]["conversations"].is_null());
    assert_eq!(tasks.answer(catalog.clone()).await["status"], 403);
    let a = tab(&host).with_conversations();
    let b = tab(&host).with_conversations();
    assert_eq!(
        a.answer(json!({"op":"conversations","path":"/tmp"})).await["status"],
        400
    );
    assert!(util::lock(&host.calls).is_empty());
    let list = a.answer(json!({"op":"list"})).await;
    let first = a.answer(catalog.clone()).await;
    let refreshed = a.answer(catalog.clone()).await;
    assert_eq!(
        refreshed["result"]["createTicket"],
        first["result"]["createTicket"]
    );
    let other = b.answer(catalog.clone()).await;
    assert_eq!(list["result"]["conversations"], true);
    let chats = &first["result"]["chats"];
    assert_eq!(
        chats[0]["taskThreadId"],
        list["result"]["tasks"][0]["threadId"]
    );
    assert_ne!(chats[1]["threadId"], chats[0]["threadId"]);
    assert_ne!(
        chats[0]["threadId"],
        other["result"]["chats"][0]["threadId"]
    );
    for secret in ["local-conversation", "private-run", "never"] {
        assert!(!first.to_string().contains(secret));
    }
    let read = json!({"op":"messages","threadId":chats[0]["threadId"]});
    assert_eq!(tasks.answer(read.clone()).await["status"], 403);
    assert_eq!(b.answer(read.clone()).await["status"], 409);
    assert_eq!(
        a.answer(json!({"op":"messages","threadId":"local-conversation"}))
            .await["status"],
        409
    );
    let page = a.answer(read).await;
    assert_eq!(page["result"]["messages"][1]["text"], "answer");
    assert!(page["result"]["ticket"].is_null());
    assert!(!page.to_string().contains("never"));
    assert!(!page.to_string().contains(&"a".repeat(64)));
    let create = json!({"op":"prompt","ticket":first["result"]["createTicket"],"text":"hello"});
    assert_eq!(b.answer(create.clone()).await["status"], 409);
    assert_eq!(a.answer(create.clone()).await["result"]["ok"], true);
    assert_eq!(a.answer(create).await["status"], 409);
    let page = a
        .answer(json!({"op":"messages","threadId":chats[1]["threadId"]}))
        .await;
    let ticket = &page["result"]["ticket"];
    assert!(ticket.is_string());
    let reopened = a
        .answer(json!({"op":"messages","threadId":chats[1]["threadId"]}))
        .await;
    assert_eq!(reopened["result"]["ticket"], *ticket);
    assert_eq!(reopened["result"]["stamp"], page["result"]["stamp"]);
    let known =
        json!({"op":"messages","threadId":chats[1]["threadId"],"known":page["result"]["stamp"]});
    assert_eq!(
        a.answer(known.clone()).await["result"],
        json!({"unchanged":true})
    );
    let mut send =
        json!({"op":"prompt","threadId":chats[0]["threadId"],"text":"more","ticket":ticket});
    assert_eq!(a.answer(send.clone()).await["status"], 409);
    send["threadId"] = chats[1]["threadId"].clone();
    for (field, value) in [
        ("tool", json!("read_file")),
        ("model", json!("override")),
        ("text", json!("x".repeat(1001))),
        ("text", json!(" ")),
    ] {
        let mut bad = send.clone();
        bad[field] = value;
        assert_eq!(a.answer(bad).await["status"], 400);
    }
    assert_eq!(a.answer(send.clone()).await["result"]["ok"], true);
    assert_eq!(a.answer(send).await["status"], 409);
    assert_ne!(a.answer(known).await["result"]["ticket"], *ticket);
    let calls = util::lock(&host.calls);
    let writes: Vec<_> = calls.iter().filter(|v| v["op"] == "send").collect();
    assert_eq!(writes.len(), 2);
    assert_eq!(*writes[0], json!({"op":"send","text":"hello"}));
    assert_eq!(
        *writes[1],
        json!({"op":"send","id":"second","revision":"a".repeat(64),"text":"more"})
    );
}

#[tokio::test]
async fn browser_revoke_discards_delayed_conversation_and_does_not_queue_writes() {
    let host = Arc::new(Desktop {
        delay: Some(Default::default()),
        ..Default::default()
    });
    let a = Arc::new(tab(&host).with_conversations());
    let catalog = a.answer(json!({"op":"conversations"})).await;
    let read = json!({"op":"messages","threadId":catalog["result"]["chats"][0]["threadId"]});
    let task = a.clone();
    let reply = tokio::spawn(async move { task.answer(read).await });
    let (started, finished) = host.delay.as_ref().unwrap();
    tokio::time::timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    let send = json!({"op":"prompt","text":"no","ticket":catalog["result"]["createTicket"]});
    assert_eq!(a.answer(send.clone()).await["status"], 409);
    a.revoke();
    finished.notify_one();
    assert_eq!(reply.await.unwrap(), json!({"status":403}));
    assert_eq!(a.answer(send).await["status"], 403);
    assert_eq!(util::lock(&host.calls).len(), 2);
}
