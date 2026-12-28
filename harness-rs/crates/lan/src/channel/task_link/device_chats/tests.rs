use super::super::{
    BrowserTasks, Grant, HostBridge, PeerRequest, PeerResponse, TaskAuthority, HOST_LIST, LIFETIME,
    PATH,
};
use super::*;
use std::{
    path::Path,
    sync::Arc,
    time::{Instant, SystemTime},
};
use tokio::sync::Notify;

#[derive(Default)]
struct Desktop {
    calls: Mutex<Vec<Value>>,
    revision: Mutex<u32>,
    stream: Mutex<Option<String>>,
    pause: Option<(Notify, Notify)>,
    wrong_scope: bool,
}

#[async_trait::async_trait]
impl HostBridge for Desktop {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        if kind == HOST_LIST {
            return Ok(
                json!([{"kind":"chat","id":"current-stream","title":"same","status":"running","actions":["steer","stop"]}]),
            );
        }
        util::lock(&self.calls).push(payload.clone());
        if kind == HOST_COMMAND {
            return Ok(json!(true));
        }
        assert_eq!(kind, HOST_DEVICE_CHAT);
        let project = if self.wrong_scope {
            json!("e".repeat(64))
        } else {
            payload["scope"].clone()
        };
        let stream = util::lock(&self.stream).clone();
        let status = if stream.is_some() {
            "running"
        } else {
            "completed"
        };
        let row = json!({"id":"local-id","title":"Question","updatedAt":1000,"project":project,
            "projectName":"Alpha","workspaceRootPath":"secret-path","status":status,"streamId":stream});
        match payload["op"].as_str() {
            Some("catalog") => {
                Ok(json!({"chats":[row],"next":null,"total":1,"apiKey":"secret-key"}))
            }
            Some("choices") => {
                let key = if payload["kind"] == "projects" {
                    "a"
                } else {
                    "b"
                };
                Ok(
                    json!({"choices":[{"id":key.repeat(64), "title":"Alpha", "provider":"Example", "token":"secret-token"}]}),
                )
            }
            Some("read") => {
                if let Some((entered, release)) = &self.pause {
                    entered.notify_one();
                    release.notified().await;
                }
                let revision = format!("{:064x}", *util::lock(&self.revision));
                Ok(
                    json!({"messages":[{"index":0,"offset":0,"role":"assistant","text":"answer","thinking":"secret-thinking"}],
                    "revision":revision,"status":status,"streamId":stream,"project":project,
                    "title":"Question","projectName":"Alpha","model":"model","provider":"Example","providerId":"secret-id"}),
                )
            }
            Some("send") => Ok(row),
            _ => panic!("unexpected desktop call"),
        }
    }
    async fn notify(&self, _: &str, _: Value) {}
}

struct Authority;
#[async_trait::async_trait]
impl TaskAuthority for Authority {
    async fn current(&self, peer: &str, _: &str) -> bool {
        peer == "mobile"
    }
    async fn disconnect(&self, _: &str, _: &str) {}
    fn receipt_dir(&self) -> &Path {
        panic!("chat tickets are not task receipts")
    }
}

fn phone(
    host: &Arc<Desktop>,
    enabled: bool,
    control: bool,
    project: Option<String>,
) -> Arc<TaskLink> {
    let mut tasks = TaskLink::new(host.clone());
    tasks.authority = Some(Arc::new(Authority));
    *util::lock(&tasks.grant) = Some(Grant {
        generation: Uuid::new_v4(),
        chats: enabled.then(|| Arc::new(Session::new())),
        project,
        id: "mobile".into(),
        name: "phone".into(),
        code: "proof".into(),
        control,
        share_team: false,
        issued: Instant::now(),
        expires: SystemTime::now() + LIFETIME,
        tickets: HashMap::new(),
        rooms: None,
    });
    Arc::new(tasks)
}
fn request(link: &TaskLink, query: Value) -> PeerRequest {
    let version = util::lock(&link.grant).as_ref().unwrap().generation;
    let mut request = PeerRequest::post(
        "mobile",
        "",
        PATH,
        json!({"op":"phoneChat","query":query,"grantVersion":version}),
    );
    request.sender_safety_code = Some("proof".into());
    request
}
async fn ask(link: &TaskLink, query: Value) -> PeerResponse {
    link.answer(request(link, query)).await
}
fn browser(host: &Arc<Desktop>) -> BrowserTasks {
    BrowserTasks::new(
        host.clone(),
        Uuid::new_v4(),
        "proof".into(),
        SystemTime::now() + LIFETIME,
    )
}

#[tokio::test]
async fn desktop_consent_scope_and_session_are_required() {
    let desktop = Arc::new(Desktop::default());
    let old = phone(&desktop, false, true, None);
    let a = phone(&desktop, true, false, Some("a".repeat(64)));
    let b = phone(&desktop, true, true, None);
    let list = json!({"op":"catalog"});
    assert_eq!(ask(&old, list.clone()).await.status, 403);
    let mut wrong = request(&a, list.clone());
    wrong.sender_safety_code = Some("other".into());
    assert_eq!(a.answer(wrong).await.status, 403);
    assert_eq!(a.answer(request(&b, list.clone())).await.status, 403);
    assert_eq!(
        ask(&a, json!({"op":"catalog","scope":null})).await.status,
        400
    );
    assert_eq!(
        ask(&a, json!({"op":"catalog","search":"x".repeat(121)}))
            .await
            .status,
        400
    );
    assert_eq!(
        ask(&a, json!({"op":"choices","kind":"models"}))
            .await
            .status,
        403
    );
    assert!(util::lock(&desktop.calls).is_empty());
    let first = ask(&a, list.clone()).await;
    assert_eq!(first.status, 200);
    assert!(first.body["createTicket"].is_null());
    let thread = &first.body["chats"][0]["threadId"];
    assert!(!first.body.to_string().contains("secret"));
    assert!(!first.body.to_string().contains("local-id"));
    let read = json!({"op":"messages","threadId":thread});
    let page = ask(&a, read.clone()).await;
    assert!(page.body["ticket"].is_null());
    assert_eq!(page.body["messages"][0]["text"], "answer");
    assert!(!page.body.to_string().contains("secret"));
    assert_eq!(ask(&b, read.clone()).await.status, 409);
    assert_eq!(
        ask(
            &a,
            json!({"op":"prompt","ticket":Uuid::new_v4(),"text":"do"})
        )
        .await
        .status,
        403
    );
    let outside = phone(
        &Arc::new(Desktop {
            wrong_scope: true,
            ..Default::default()
        }),
        true,
        true,
        Some("a".repeat(64)),
    );
    assert_eq!(ask(&outside, list).await.status, 403);
    let mut lan = phone(&desktop, true, true, None);
    Arc::get_mut(&mut lan).unwrap().authority = None;
    let mut body = request(&lan, read);
    body.body
        .as_mut()
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("grantVersion");
    assert_eq!(lan.answer(body).await.status, 403);
}

#[tokio::test]
async fn choices_and_command_tickets_never_cross_computers_or_turns() {
    let desktop = Arc::new(Desktop::default());
    let a = phone(&desktop, true, true, None);
    let b = phone(&desktop, true, true, None);
    let list = ask(&a, json!({"op":"catalog"})).await.body;
    let projects = ask(&a, json!({"op":"choices","kind":"projects"}))
        .await
        .body;
    let models = ask(&a, json!({"op":"choices","kind":"models"})).await.body;
    let project = &projects["choices"][0]["key"];
    let model = &models["choices"][0]["key"];
    assert!(!models.to_string().contains("secret"));
    let other = ask(&b, json!({"op":"catalog"})).await.body;
    let mut prompt = json!({"op":"prompt","text":"hello","model":model,"project":project,"ticket":other["createTicket"]});
    assert_eq!(ask(&b, prompt.clone()).await.status, 409);
    prompt["ticket"] = list["createTicket"].clone();
    assert_eq!(ask(&a, prompt.clone()).await.status, 200);
    assert_eq!(ask(&a, prompt).await.status, 409);
    {
        let calls = util::lock(&desktop.calls);
        let sent = calls.last().unwrap();
        assert_eq!(sent["model"], "b".repeat(64));
        assert_eq!(sent["project"], "a".repeat(64));
        assert_eq!(sent["browser"], false);
    }
    let thread = &list["chats"][0]["threadId"];
    let mut read = json!({"op":"messages","threadId":thread});
    let page = ask(&a, read.clone()).await.body;
    read["known"] = page["stamp"].clone();
    assert_eq!(ask(&a, read.clone()).await.body, json!({"unchanged":true}));
    read["before"] = json!({"index":1,"offset":0});
    assert!(ask(&a, read.clone()).await.body["ticket"].is_null());
    *util::lock(&desktop.revision) = 1;
    assert_eq!(ask(&a, read.clone()).await.status, 409);
    read.as_object_mut().unwrap().remove("before");
    let new = ask(&a, read).await.body;
    assert_ne!(new["stamp"], page["stamp"]);
    let mut follow =
        json!({"op":"prompt","ticket":page["ticket"],"threadId":thread,"text":"continue"});
    assert_eq!(ask(&a, follow.clone()).await.status, 409);
    follow["ticket"] = new["ticket"].clone();
    follow["project"] = project.clone();
    assert_eq!(ask(&a, follow.clone()).await.status, 400);
    follow.as_object_mut().unwrap().remove("project");
    assert_eq!(ask(&a, follow.clone()).await.status, 200);
    assert_eq!(ask(&a, follow).await.status, 409);
}

#[tokio::test]
async fn stop_and_steer_only_the_stream_that_was_displayed() {
    let host = Arc::new(Desktop::default());
    *util::lock(&host.stream) = Some("current-stream".into());
    let a = phone(&host, true, true, None);
    let list = ask(&a, json!({"op":"catalog"})).await.body;
    let thread = &list["chats"][0]["threadId"];
    let query = json!({"op":"messages","threadId":thread});
    let page = ask(&a, query.clone()).await.body;
    *util::lock(&host.revision) = 1;
    let changed = ask(&a, query.clone()).await.body;
    assert_ne!(page["stamp"], changed["stamp"]);
    assert_eq!(page["ticket"], changed["ticket"]);
    let mut steer =
        json!({"op":"interrupt","text":"amend","threadId":thread,"ticket":changed["ticket"]});
    assert_eq!(ask(&a, steer.clone()).await.status, 200);
    assert_eq!(ask(&a, steer.clone()).await.status, 409);
    let current = ask(&a, query).await.body;
    assert_ne!(page["ticket"], current["ticket"]);
    steer["ticket"] = current["ticket"].clone();
    steer.as_object_mut().unwrap().remove("text");
    *util::lock(&host.stream) = Some("new-stream".into());
    assert_eq!(ask(&a, steer).await.status, 409);
    let calls = util::lock(&host.calls);
    let executed: Vec<_> = calls.iter().filter(|e| e["kind"] == "chat").collect();
    assert_eq!(executed.len(), 1);
    assert_eq!(executed[0]["id"], "current-stream");
    assert_eq!(executed[0]["action"], "steer");
}

#[tokio::test]
async fn new_browser_directory_requires_content_approval_and_matches_only_its_task_tickets() {
    let host = Arc::new(Desktop::default());
    *util::lock(&host.stream) = Some("current-stream".into());
    let directory = json!({"op":"workspace","query":{"op":"catalog"}});
    assert_eq!(
        browser(&host).answer(directory.clone()).await["status"],
        403
    );
    let a = browser(&host).with_conversations();
    let b = browser(&host).with_conversations();
    let tasks = a.answer(json!({"op":"list"})).await;
    assert_eq!(tasks["result"]["workspace"], true);
    let listing = a.answer(directory.clone()).await;
    let row = &listing["result"]["chats"][0];
    assert_eq!(row["taskThreadId"], tasks["result"]["tasks"][0]["threadId"]);
    assert_ne!(
        row["threadId"],
        b.answer(directory).await["result"]["chats"][0]["threadId"]
    );
    let read = json!({"op":"workspace","query":{"op":"messages","threadId":row["threadId"]}});
    assert_eq!(b.answer(read.clone()).await["status"], 409);
    let page = a.answer(read).await;
    assert_eq!(page["status"], 200);
    assert!(page["result"]["ticket"].is_null());
    let stop = json!({"op":"workspace","query":{"op":"interrupt","threadId":row["threadId"],"ticket":Uuid::new_v4()}});
    assert_eq!(a.answer(stop).await["status"], 403);
    let fake = json!({"op":"workspace","query":{"op":"catalog","browser":false}});
    assert_eq!(a.answer(fake).await["status"], 400);
    assert!(util::lock(&host.calls).iter().all(|s| s["browser"] == true));
}

#[tokio::test]
async fn revoke_cancels_a_late_mobile_history_reply() {
    let host = Arc::new(Desktop {
        pause: Some(Default::default()),
        ..Default::default()
    });
    let phone = phone(&host, true, true, None);
    let list = ask(&phone, json!({"op":"catalog"})).await.body;
    let reader = phone.clone();
    let work = tokio::spawn(async move {
        ask(
            &reader,
            json!({"op":"messages","threadId":list["chats"][0]["threadId"]}),
        )
        .await
    });
    let (entered, release) = host.pause.as_ref().unwrap();
    entered.notified().await;
    assert_eq!(ask(&phone, json!({"op":"catalog"})).await.status, 409);
    phone.revoke();
    release.notify_one();
    let late = work.await.unwrap();
    assert_eq!(late.status, 403);
    assert!(!late.body.to_string().contains("answer"));
}
