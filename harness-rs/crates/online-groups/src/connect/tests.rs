use super::*;
use std::{sync::atomic::AtomicUsize, time::Duration};

#[test]
fn only_appearance_preferences_may_leave_the_device() {
    use super::operations::sync_preferences;
    let valid = json!({"revision":0, "theme":"system", "chatFontSize":16});
    assert_eq!(sync_preferences(&valid).unwrap(), valid);
    for (field, value) in [
        ("apiKey", json!("test-fixture")),
        ("theme", json!("file:///local")),
        ("theme", json!({"private":"local"})),
        ("revision", json!(-1)),
        ("chatFontSize", json!(11)),
        ("chatFontSize", json!(25)),
        ("chatFontSize", json!("18")),
    ] {
        let mut input = valid.clone();
        input[field] = value;
        assert!(sync_preferences(&input).is_err());
    }
}

#[test]
fn display_names_follow_the_web_and_mobile_limits() {
    let parse = |s: &str| account_name(&json!({"name":s}), "name").map(str::to_owned);
    assert_eq!(parse("  银河边的企鹅  ").unwrap(), "银河边的企鹅");
    assert!(parse(&"🐈".repeat(30)).is_ok());
    assert!(parse(&"🐈".repeat(31)).is_err());
    for name in ["", "  ", "A\nB", "A\u{202e}B"] {
        assert!(parse(name).is_err());
    }
}

#[derive(Default)]
struct Tasks(AtomicUsize);
#[async_trait::async_trait]
impl HostBridge for Tasks {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        match kind {
            "taskLink.list" => Ok(json!([
                {"kind":"project","id":"never-reveal","title":"同名工作区","status":"ready","actions":["start"]},
                {"kind":"chat","id":"private","title":"不在共享项目内","status":"running","actions":["stop"]},
            ])),
            "taskLink.command" => {
                assert_eq!(payload["id"], "never-reveal");
                assert_eq!(payload["action"], "start");
                self.0.fetch_add(1, Ordering::SeqCst);
                Ok(json!(true))
            }
            _ => Err("not permitted".into()),
        }
    }
    async fn notify(&self, _event: &str, _payload: Value) {}
}

struct Temp(PathBuf);
impl Temp {
    fn root() -> Self {
        Self(std::env::temp_dir().join(format!("wb-connect-{}", Uuid::new_v4())))
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn origin() -> String {
    std::env::var("WORLDBASE_CONNECT_TEST_URL").unwrap_or_else(|_| "http://127.0.0.1:18791".into())
}
async fn call(h: &Connect, account: &Value, mut arg: Value) -> Value {
    arg["spaceId"] = account["spaceId"].clone();
    let op = arg["op"].clone();
    h.call(arg).await.unwrap_or_else(|e| panic!("{op}: {e}"))
}
async fn setup(h: &Connect, name: &str, region: &str) -> Value {
    let user = h
        .call(json!({"op":"register","accountName":name,"name":name,"region":region}))
        .await
        .unwrap();
    assert!(user.get("token").is_none());
    user
}
async fn directory(h: &Connect, account: &Value, peer: &str) -> Value {
    for _ in 0..60 {
        let data = call(h, account, json!({"op":"directory"})).await;
        if data["connected"] == true
            && (peer.is_empty()
                || data["devices"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|d| d["id"] == peer && d["online"] == true))
        {
            return data;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let space = h
        .lookup(account["spaceId"].as_str().unwrap())
        .await
        .unwrap();
    panic!(
        "peer unavailable: {:?}",
        space
            .channel
            .dispatch("lan.channel.relayStatus", json!({}))
            .await
    )
}
async fn decide(h: &Connect, owner: &Value, link: &Value) -> Value {
    let data = directory(h, owner, "").await;
    let item = data["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == link["id"])
        .unwrap();
    call(
        h,
        owner,
        json!({"op":"decide","linkId":item["id"],"approved":true,"safetyCode":item["safetyCode"]}),
    )
    .await
}
async fn pair(h: &Connect, owner: &Value, new: &Connect, region: &str) -> Value {
    let link = call(h, owner, json!({"op":"link","purpose":"device"})).await;
    let wait = new
        .call(json!({"op":"pair","name":"Test client","region":region,"code":link["code"]}))
        .await
        .unwrap();
    assert_eq!(wait["pending"], true);
    decide(h, owner, &link).await;
    let account = call(new, &wait, json!({"op":"finish"})).await;
    assert_eq!(account["account"]["id"], owner["account"]["id"]);
    assert_eq!(account["device"]["safetyCode"], wait["safetyCode"]);
    directory(new, &account, owner["device"]["id"].as_str().unwrap()).await;
    directory(h, owner, account["device"]["id"].as_str().unwrap()).await;
    account
}

#[tokio::test]
async fn local_client_is_opt_in_and_has_no_arbitrary_endpoint_or_host_operations() {
    let tmp = Temp::root();
    let hub = Connect::at(
        &tmp.0,
        Arc::new(Tasks::default()),
        false,
        "http://insecure.example",
    );
    let data = hub.call(json!({"op":"accounts"})).await.unwrap();
    assert_eq!(data["origin"], PUBLIC_ORIGIN);
    assert_eq!(data["accounts"], json!([]));
    assert!(!tmp.0.exists());
    for op in ["grant", "proxy", "connectRelay", "groups", "task", "finish"] {
        assert!(hub
            .call(json!({"op":op,"spaceId":"../../outside"}))
            .await
            .is_err());
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn rename_account_survives_restart_and_remote_edits() {
    let tmp = Temp::root();
    let open = || Connect::at(&tmp.0.join("mac"), Arc::new(crate::NoHost), true, &origin());
    let mac = open();
    let mobile = Connect::at(
        &tmp.0.join("phone"),
        Arc::new(crate::NoHost),
        false,
        &origin(),
    );
    let owner = setup(&mac, "Original", "apac").await;
    let phone = pair(&mac, &owner, &mobile, "apac").await;
    let first = call(
        &mac,
        &owner,
        json!({"op":"renameAccount","previousName":"Original","name":"  云端水豚  "}),
    )
    .await;
    assert_eq!(first["name"], "云端水豚");
    assert_eq!(first["id"], owner["account"]["id"]);
    assert_eq!(
        mac.saved_accounts().unwrap()["accounts"][0]["account"]["name"],
        first["name"]
    );
    let mut expected = owner.clone();
    expected["account"] = first.clone();
    assert_eq!(
        mac.call(json!({"op":"accounts"})).await.unwrap()["accounts"][0],
        expected
    );
    mac.shutdown().await;
    let restored = open();
    assert_eq!(
        restored.call(json!({"op":"accounts"})).await.unwrap()["accounts"][0],
        expected
    );
    assert_eq!(
        call(&mobile, &phone, json!({"op":"directory"})).await["account"],
        first
    );
    assert!(mobile
        .call(json!({"op":"renameAccount","spaceId":phone["spaceId"],
        "previousName":"Original","name":"Stale"}))
        .await
        .is_err());
    let second = call(
        &mobile,
        &phone,
        json!({"op":"renameAccount","previousName":first["name"],"name":"Mochi Cat"}),
    )
    .await;
    assert_eq!(
        call(&restored, &owner, json!({"op":"directory"})).await["account"],
        second
    );
    let saved = &restored.saved_accounts().unwrap()["accounts"][0];
    assert_eq!(saved["account"]["name"], "Mochi Cat");
    assert_eq!(saved["device"]["name"], "Original");
    restored.shutdown().await;
    mobile.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn connect_stack() {
    let tmp = Temp::root();
    let first_tasks = Arc::new(Tasks::default());
    let second_tasks = Arc::new(Tasks::default());
    let a = Connect::at(&tmp.0.join("mac"), first_tasks.clone(), true, &origin());
    let b = Connect::at(
        &tmp.0.join("windows"),
        second_tasks.clone(),
        true,
        &origin(),
    );
    let c = Connect::at(
        &tmp.0.join("linux"),
        Arc::new(Tasks::default()),
        true,
        &origin(),
    );
    let phone = Connect::at(
        &tmp.0.join("phone"),
        Arc::new(crate::NoHost),
        false,
        &origin(),
    );
    let u = setup(&a, "A", "apac").await;
    directory(&a, &u, "").await;
    let v = pair(&a, &u, &b, "weur").await;
    let m = pair(&a, &u, &phone, "wnam").await;
    let w = setup(&c, "B", "apac").await;
    let n = pair(&c, &w, &phone, "apac").await;
    assert_ne!(m["spaceId"], n["spaceId"]);
    assert_ne!(m["device"]["id"], n["device"]["id"]);
    let roster = directory(&phone, &m, v["device"]["id"].as_str().unwrap()).await;
    assert_eq!(roster["devices"].as_array().unwrap().len(), 3);
    let mut used = None;
    for (desktop, host) in [(&a, &u), (&b, &v)] {
        let grant = call(
            desktop,
            host,
            json!({"op":"grant","peerId":m["device"]["id"],
            "safetyCode":m["device"]["safetyCode"],"control":true}),
        )
        .await;
        let mut task = json!({"op":"task","spaceId":m["spaceId"],"peerId":host["device"]["id"],
            "safetyCode":host["device"]["safetyCode"],"version":grant["version"],"request":{"op":"list"}});
        let snapshot = call(&phone, &m, task.clone()).await;
        assert_eq!(snapshot["tasks"][0]["title"], "同名工作区");
        assert!(!snapshot.to_string().contains("never-reveal"));
        let mut wrong = task.clone();
        wrong["spaceId"] = n["spaceId"].clone();
        assert!(phone.call(wrong).await.is_err());
        task["request"] =
            json!({"op":"command","action":"start","ticket":snapshot["tasks"][0]["ticket"]});
        if let Some(ticket) = used.take() {
            let mut stale = task.clone();
            stale["request"]["ticket"] = ticket;
            assert!(phone.call(stale).await.is_err());
        }
        used = Some(task["request"]["ticket"].clone());
        assert_eq!(phone.call(task.clone()).await.unwrap()["ok"], true);
        assert_eq!(phone.call(task.clone()).await.unwrap()["ok"], true);
        let mut receipt = task.clone();
        receipt["request"] = json!({"op":"receipt","ticket":snapshot["tasks"][0]["ticket"]});
        assert_eq!(
            phone.call(receipt.clone()).await.unwrap()["status"],
            "accepted"
        );
        receipt["version"] = json!(Uuid::new_v4());
        assert!(phone.call(receipt).await.is_err());
        let mut stale_read = task.clone();
        stale_read["version"] = json!(Uuid::new_v4());
        stale_read["request"] = json!({"op":"list"});
        assert!(phone.call(stale_read).await.is_err());
        call(
            desktop,
            host,
            json!({"op":"unshare","peerId":m["device"]["id"]}),
        )
        .await;
        assert!(phone.call(task).await.is_err());
    }
    assert_eq!(first_tasks.0.load(Ordering::SeqCst), 1);
    assert_eq!(second_tasks.0.load(Ordering::SeqCst), 1);
    // A shared computer, independently of the primary identity signed in on this phone.
    let link = call(
        &b,
        &v,
        json!({"op":"link","purpose":"host","audience":n["account"]["id"]}),
    )
    .await;
    call(&phone, &n, json!({"op":"claim","code":link["code"]})).await;
    decide(&b, &v, &link).await;
    directory(&phone, &n, v["device"]["id"].as_str().unwrap()).await;
    let projects = call(&b, &v, json!({"op":"projects"})).await;
    let grant = call(
        &b,
        &v,
        json!({"op":"grant","peerId":n["device"]["id"],"safetyCode":n["device"]["safetyCode"],
        "control":false,"project":projects[0]["project"]}),
    )
    .await;
    let listing = call(
        &phone,
        &n,
        json!({"op":"task","version":grant["version"],"peerId":v["device"]["id"],
        "safetyCode":v["device"]["safetyCode"],"request":{"op":"list"}}),
    )
    .await;
    assert_eq!(listing["control"], false);
    assert_eq!(listing["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(listing["tasks"][0]["actions"], json!([]));

    let appearance = json!({"op":"savePreferences","preferences":{"theme":"dark","chatFontSize":19,"revision":0}});
    let saved = call(&phone, &m, appearance.clone()).await;
    assert_eq!(saved["revision"], 1);
    assert_eq!(call(&b, &v, json!({"op":"preferences"})).await, saved);
    assert_eq!(
        call(&phone, &n, json!({"op":"preferences"})).await["revision"],
        0
    );
    let mut stale = appearance;
    stale["spaceId"] = v["spaceId"].clone();
    assert!(b.call(stale).await.is_err());

    let profile = json!({"mode":"local","modelId":null,"allowedHostIds":[v["device"]["id"]],"dailyTokens":3000,"perRunTokens":500,"revision":0});
    call(&phone, &m, json!({"op":"saveProfile","profile":profile})).await;
    assert_eq!(
        call(&b, &v, json!({"op":"models"})).await["profile"]["revision"],
        1
    );
    assert_eq!(
        call(&phone, &n, json!({"op":"models"})).await["profile"]["revision"],
        0
    );

    let mut rooms = vec![];
    for title in ["alpha", "bravo"] {
        let group = call(
            &a,
            &u,
            json!({"op":"groups","action":"create","args":[{"name":title}]}),
        )
        .await;
        let gid = group["id"].clone();
        let invitation = call(
            &a,
            &u,
            json!({"op":"link","purpose":"group","audience":n["account"]["id"],"groupId":gid}),
        )
        .await;
        let request = call(
            &phone,
            &n,
            json!({"op":"claim","purpose":"group","code":invitation["code"]}),
        )
        .await;
        assert_eq!(request["pending"], true);
        let delivery = decide(&a, &u, &request).await;
        assert_eq!(delivery["accountMembership"], true);
        wait_room(&phone, &n, &gid, "member").await;
        let state = call(&phone, &n, json!({"op":"groups","action":"state"})).await;
        assert!(!state.to_string().contains("inviteToken"));
        assert_eq!(state["inbox"], json!([]));
        wait_room(&b, &v, &gid, "owner").await;
        wait_room(&c, &w, &gid, "member").await;
        rooms.push(gid);
    }
    call(
        &a,
        &u,
        json!({"op":"removeMember","groupId":rooms[0],"peerId":n["device"]["id"]}),
    )
    .await;
    let remaining = call(&phone, &n, json!({"op":"groups","action":"state"})).await;
    assert_eq!(remaining["groups"].as_array().unwrap().len(), 1);
    assert_eq!(remaining["groups"][0]["id"], rooms[1]);
    for action in ["getGroup", "sendMessage", "sync"] {
        assert!(phone
            .call(json!({"spaceId":n["spaceId"],"op":"groups","action":action,
            "args":[rooms[0],"revoked"]}))
            .await
            .is_err());
    }
    let old_room = call(
        &a,
        &u,
        json!({"op":"groups","action":"getGroup","args":[rooms[0]]}),
    )
    .await;
    assert!(!old_room["group"]["members"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["peerId"] == n["device"]["id"]));
    for (i, gid) in rooms.iter().enumerate() {
        let space = phone.lookup(n["spaceId"].as_str().unwrap()).await.unwrap();
        assert_eq!(
            space
                .channel
                .allows_group(u["device"]["id"].as_str().unwrap(), gid.as_str().unwrap()),
            i == 1
        );
    }
    let msg = call(
        &phone,
        &n,
        json!({"op":"groups","action":"sendMessage","args":[rooms[1],"hello from the phone"]}),
    )
    .await;
    assert_eq!(msg["deliveryErrors"], json!([]));
    let state = call(
        &a,
        &u,
        json!({"op":"groups","action":"getGroup","args":[rooms[1]]}),
    )
    .await;
    assert!(state["group"]["messages"]
        .to_string()
        .contains("hello from the phone"));
    // Cross several credit windows, including a non-aligned tail. A relay
    // that loses a credit or stalls once the sender runs out will time out.
    let data = crate::text::encode_base64(&vec![0x43; 768 * 1024 + 23]);
    let sent = call(
        &a,
        &u,
        json!({"op":"groups","action":"sendMessage","args":[rooms[1],"large attachment",
            [{"name":"test.txt","mimeType":"text/plain","dataBase64":data},
             {"name":"note.txt","mimeType":"text/plain","dataBase64":"SGk="}]]}),
    )
    .await;
    assert_eq!(sent["deliveryErrors"], json!([]));
    let copy = call(
        &phone,
        &n,
        json!({"op":"groups","action":"getGroup","args":[rooms[1]]}),
    )
    .await;
    let attachments = &copy["group"]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["content"] == "large attachment")
        .unwrap()["attachments"];
    let file = &attachments[0]["id"];
    let receiver = phone.lookup(n["spaceId"].as_str().unwrap()).await.unwrap();
    let cached = |index: usize| {
        receiver.groups.shared.with_state(|s| {
            s.store.read_attachment(
                rooms[1].as_str().unwrap(),
                attachments[index]["id"].as_str().unwrap(),
            )
        })
    };
    assert!(cached(0).is_none());
    assert_eq!(cached(1).as_deref(), Some(b"Hi".as_slice()));
    let download = call(
        &phone,
        &n,
        json!({"op":"groups","action":"readAttachment","args":[rooms[1],file]}),
    )
    .await;
    assert!(download["dataBase64"] == data);
    assert_eq!(cached(0).unwrap().len(), 768 * 1024 + 23);
    drop(receiver);
    call(
        &phone,
        &n,
        json!({"op":"groups","action":"sync","args":[rooms[1]]}),
    )
    .await;
    call(&phone, &m, json!({"op":"logout"})).await;
    assert!(phone
        .call(json!({"op":"directory","spaceId":m["spaceId"]}))
        .await
        .is_err());
    phone.shutdown().await;
    let restored = Connect::at(
        &tmp.0.join("phone"),
        Arc::new(crate::NoHost),
        false,
        &origin(),
    );
    let list = restored.call(json!({"op":"accounts"})).await.unwrap();
    assert_eq!(list["accounts"].as_array().unwrap().len(), 1);
    directory(&restored, &n, w["device"]["id"].as_str().unwrap()).await;
    for hub in [&a, &b, &c, &restored] {
        hub.shutdown().await;
    }
}

async fn wait_room(peer: &Connect, v: &Value, gid: &Value, role: &str) {
    let data = directory(peer, v, "").await;
    assert!(!data.to_string().contains("accessToken"));
    let entry = data["officialGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["groupId"] == *gid)
        .unwrap();
    assert_eq!(entry["role"], role);
    let space = peer.lookup(v["spaceId"].as_str().unwrap()).await.unwrap();
    space.await_roster(gid.as_str().unwrap()).await;
    let state = call(peer, v, json!({"op":"groups","action":"state"})).await;
    assert!(state["groups"]
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g["id"] == *gid));
    assert!(!state.to_string().contains("accessToken"));
}
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn ten_devices_two_groups() {
    let tmp = Temp::root();
    let tasks = Arc::new(Tasks::default());
    let host = Connect::at(&tmp.0.join("owner"), tasks.clone(), true, &origin());
    let owner = setup(&host, "multi", "weur").await;
    directory(&host, &owner, "").await;
    let mut peers = Vec::new();
    for i in 0..9 {
        let peer = Connect::at(
            &tmp.0.join(format!("peer-{i}")),
            Arc::new(crate::NoHost),
            i != 0,
            &origin(),
        );
        let identity = if i == 0 {
            pair(&host, &owner, &peer, "wnam").await
        } else if i == 2 {
            let (other, other_id) = &peers[1];
            pair(other, other_id, &peer, "weur").await
        } else {
            setup(&peer, &format!("peer-{i}"), ["apac", "weur", "wnam"][i % 3]).await
        };
        directory(&peer, &identity, "").await;
        peers.push((peer, identity));
    }
    let (phone, m) = &peers[0];
    let grant = call(
        &host,
        &owner,
        json!({"op":"grant","peerId":m["device"]["id"],
        "safetyCode":m["device"]["safetyCode"],"control":true}),
    )
    .await;
    let mut task = json!({"op":"task","peerId":owner["device"]["id"],
        "safetyCode":owner["device"]["safetyCode"],"version":grant["version"],"request":{"op":"list"}});
    let before = call(phone, m, task.clone()).await;
    let mut gids = Vec::new();
    for title in ["team1", "team2"] {
        let created = call(
            &host,
            &owner,
            json!({"op":"groups","action":"create","args":[{"name":title}]}),
        )
        .await;
        let invite = call(
            &host,
            &owner,
            json!({"op":"link","purpose":"group","groupId":created["id"],
            "seconds":3600,"maxUses":7,"approvalRequired":false}),
        )
        .await;
        for (i, (peer, v)) in peers.iter().enumerate() {
            if i == 0 {
                continue;
            }
            let claim = call(
                peer,
                v,
                json!({"op":"claim","purpose":"group","code":invite["code"]}),
            )
            .await;
            assert_eq!(claim["pending"], false);
            assert_eq!(claim["alreadyMember"] == true, i == 2);
        }
        for (i, (peer, v)) in peers.iter().enumerate() {
            wait_room(
                peer,
                v,
                &created["id"],
                if i == 0 { "owner" } else { "member" },
            )
            .await;
        }
        let data = directory(&host, &owner, "").await;
        let entry = data["groupInvites"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == invite["id"])
            .unwrap();
        assert_eq!(entry["used"], 7);
        assert_eq!(entry.get("code"), None);
        let members: Vec<_> = data["members"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["groupId"] == created["id"])
            .collect();
        assert_eq!(members.len(), 10);
        assert_eq!(
            members
                .iter()
                .map(|m| m["accountId"].as_str().unwrap())
                .collect::<std::collections::HashSet<_>>()
                .len(),
            8
        );
        gids.push(created["id"].clone());
        let result = call(
            &host,
            &owner,
            json!({"op":"groups","action":"sendMessage","args":[created["id"],title]}),
        )
        .await;
        assert_eq!(result["deliveryErrors"], json!([]));
        for (peer, v) in &peers {
            let state = call(
                peer,
                v,
                json!({"op":"groups","action":"getGroup","args":[created["id"]]}),
            )
            .await;
            assert!(state["group"]["messages"].to_string().contains(title));
        }
    }
    task["request"] =
        json!({"op":"command","action":"start","ticket":before["tasks"][0]["ticket"]});
    assert_eq!(call(phone, m, task.clone()).await["ok"], true);
    assert_eq!(tasks.0.load(Ordering::SeqCst), 1);
    let (offline, offline_id) = &peers[1];
    offline.shutdown().await;
    call(
        &host,
        &owner,
        json!({"op":"removeMember","groupId":gids[0],"peerId":offline_id["device"]["id"]}),
    )
    .await;
    let (other, other_id) = &peers[2];
    let state = call(other, other_id, json!({"op":"groups","action":"state"})).await;
    assert_eq!(state["groups"].as_array().unwrap().len(), 1);
    assert_eq!(state["groups"][0]["id"], gids[1]);
    directory(offline, offline_id, "").await;
    let state = call(offline, offline_id, json!({"op":"groups","action":"state"})).await;
    assert_eq!(state["groups"].as_array().unwrap().len(), 1);
    assert_eq!(state["groups"][0]["id"], gids[1]);
    task["request"] = json!({"op":"receipt","ticket":before["tasks"][0]["ticket"]});
    assert_eq!(call(phone, m, task).await["status"], "accepted");
    if let Ok(secs) = std::env::var("WORLDBASE_CONNECT_IDLE_SECONDS") {
        tokio::time::sleep(Duration::from_secs(secs.parse::<u64>().unwrap().min(1100))).await;
        for (peer, v) in &peers {
            assert_eq!(
                call(peer, v, json!({"op":"directory"})).await["connected"],
                true
            );
        }
    }
    for (peer, _) in &peers {
        peer.shutdown().await;
    }
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn pairing_survives_restart_and_late_cancel_revokes_only_the_new_binding() {
    let tmp = Temp::root();
    let desktop = Connect::at(
        &tmp.0.join("mac"),
        Arc::new(Tasks::default()),
        true,
        &origin(),
    );
    let phone = Connect::at(
        &tmp.0.join("mobile"),
        Arc::new(crate::NoHost),
        false,
        &origin(),
    );
    let host = setup(&desktop, "owner", "apac").await;
    directory(&desktop, &host, "").await;
    for finish in [false, true] {
        let link = call(&desktop, &host, json!({"op":"link","purpose":"device"})).await;
        let pending = phone
            .call(json!({"op":"pair","name":"Phone","region":"wnam","code":link["code"]}))
            .await
            .unwrap();
        phone.shutdown().await;
        decide(&desktop, &host, &link).await;
        let restored = phone.call(json!({"op":"accounts"})).await.unwrap();
        assert_eq!(restored["pending"], pending);
        if finish {
            let paired = call(&phone, &pending, json!({"op":"finish"})).await;
            assert_eq!(paired["account"]["id"], host["account"]["id"]);
            assert_ne!(paired["device"]["id"], host["device"]["id"]);
        } else {
            call(&phone, &pending, json!({"op":"cancel"})).await;
            let data = directory(&desktop, &host, "").await;
            assert_eq!(data["devices"].as_array().unwrap().len(), 1);
        }
    }
    phone.shutdown().await;
    desktop.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn browser_handoff_restores_without_persisting_or_reissuing_a_login_url() {
    let tmp = Temp::root();
    let phone = Connect::at(&tmp.0, Arc::new(crate::NoHost), false, &origin());
    let pending = phone
        .call(json!({"op":"login","name":"Phone","region":"apac"}))
        .await
        .unwrap();
    let state = pending["loginUrl"]
        .as_str()
        .unwrap()
        .split_once("?state=")
        .unwrap()
        .1;
    assert_eq!(pending["browserLogin"], true);
    let path = phone.root.join(pending["spaceId"].as_str().unwrap());
    phone.shutdown().await;
    let on_disk = std::fs::read_to_string(path.join(LOGIN_MARKER)).unwrap();
    assert!(!on_disk.contains(state) && !on_disk.contains("loginUrl"));
    let marker = PendingLogin::read(&path).unwrap();
    assert_eq!(
        marker.state_hash,
        format!("{:x}", Sha256::digest(state.as_bytes()))
    );
    let restored = phone.call(json!({"op":"accounts"})).await.unwrap();
    assert!(!restored.to_string().contains(&marker.state_hash));
    let mut expected = pending.clone();
    expected.as_object_mut().unwrap().remove("loginUrl");
    assert_eq!(restored["pending"], expected);
    assert_eq!(
        call(&phone, &pending, json!({"op":"finish"})).await,
        expected
    );
    call(&phone, &pending, json!({"op":"cancel"})).await;
    assert!(!path.exists());
    phone.shutdown().await;
    assert!(phone.call(json!({"op":"accounts"})).await.unwrap()["pending"].is_null());
    phone.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn duplicate_sign_in_selects_the_original_profile_and_cleans_up_the_new_certificate() {
    let tmp = Temp::root();
    let desktop = Connect::at(
        &tmp.0.join("host"),
        Arc::new(Tasks::default()),
        true,
        &origin(),
    );
    let phone = Connect::at(
        &tmp.0.join("phone"),
        Arc::new(crate::NoHost),
        false,
        &origin(),
    );
    let owner = setup(&desktop, "owner", "apac").await;
    let original = pair(&desktop, &owner, &phone, "apac").await;
    for revoked in [false, true] {
        if revoked {
            call(
                &desktop,
                &owner,
                json!({"op":"revoke","peerId":original["device"]["id"]}),
            )
            .await;
        }
        let link = call(&desktop, &owner, json!({"op":"link","purpose":"device"})).await;
        let pending = phone
            .call(json!({"op":"pair","name":"Other","region":"weur","code":link["code"]}))
            .await
            .unwrap();
        decide(&desktop, &owner, &link).await;
        let result = phone
            .call(json!({"op":"finish","spaceId":pending["spaceId"]}))
            .await;
        if revoked {
            assert!(result.unwrap_err().message.contains("授权已失效"));
        } else {
            let selected = result.unwrap();
            assert_eq!(selected["existing"], true);
            assert_eq!(selected["spaceId"], original["spaceId"]);
            assert_eq!(selected["device"], original["device"]);
        }
        assert!(!phone
            .root
            .join(pending["spaceId"].as_str().unwrap())
            .exists());
        let profiles = phone.call(json!({"op":"accounts"})).await.unwrap();
        assert!(profiles["pending"].is_null());
        assert_eq!(profiles["accounts"], json!([original]));
        let devices = call(&desktop, &owner, json!({"op":"directory"})).await;
        assert_eq!(
            devices["devices"].as_array().unwrap().len(),
            if revoked { 1 } else { 2 }
        );
    }
    call(&phone, &original, json!({"op":"logout","localOnly":true})).await;
    let replacement = pair(&desktop, &owner, &phone, "apac").await;
    assert_ne!(replacement["device"]["id"], original["device"]["id"]);
    phone.shutdown().await;
    desktop.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn connect_vault_sync() {
    let tmp = Temp::root();
    let a = Connect::at(
        &tmp.0.join("desktop"),
        Arc::new(Tasks::default()),
        true,
        &origin(),
    );
    let b = Connect::at(
        &tmp.0.join("phone"),
        Arc::new(crate::NoHost),
        false,
        &origin(),
    );
    let owner = setup(&a, "Vault desktop", "apac").await;
    let mobile = pair(&a, &owner, &b, "weur").await;
    let extra = setup(&b, "Other account", "wnam").await;
    let account = owner["account"]["id"].as_str().unwrap();
    let status = json!({"op":"vault","action":"status"});
    let generate = json!({"op":"vault","action":"generate"});
    assert_eq!(call(&a, &owner, status.clone()).await["revision"], 0);
    let code = call(&a, &owner, generate.clone()).await["code"].clone();
    let replacement = call(&b, &mobile, generate).await["code"].clone();
    let mock = "test-private-local-value";
    let first = call(
        &a,
        &owner,
        json!({"op":"vault","action":"put","sourceId":"local1",
        "recovery":code,"revision":0,"source":{"name":"Testing","baseUrl":"https://test.invalid/v1",
        "apiProtocol":"openai-responses","activeModel":"x1","apiKey":mock}}),
    )
    .await;
    assert_eq!(first["revision"], 1);
    assert!(!first.to_string().contains(mock));
    let id = first["entries"][0]["id"].clone();
    assert_eq!(call(&b, &extra, status.clone()).await["enabled"], false);
    let space = b.lookup(mobile["spaceId"].as_str().unwrap()).await.unwrap();
    let raw = space.api.get("/v1/vault").await.unwrap().to_string();
    for secret in [
        mock,
        "test.invalid",
        code.as_str().unwrap(),
        id.as_str().unwrap(),
    ] {
        assert!(!raw.contains(secret));
    }
    let unlock = json!({"op":"vault","action":"unlock","revision":1,"recovery":code,"spaceId":mobile["spaceId"]});
    assert_eq!(
        b.call(unlock.clone()).await.unwrap()["entries"],
        first["entries"]
    );
    let mut wrong = unlock.clone();
    wrong["recovery"] = replacement.clone();
    assert!(b.call(wrong).await.is_err());
    let mut import = unlock.clone();
    import["action"] = json!("import");
    import["entryId"] = id.clone();
    import["expectedUrl"] = json!("https://different.invalid/");
    assert!(b.call(import.clone()).await.is_err());
    import["expectedUrl"] = json!("https://test.invalid/v1");
    let entry = b.call(import).await.unwrap();
    assert_eq!(entry["transfer"]["apiKey"], mock);
    assert_eq!(
        entry["transfer"]["id"],
        format!("wbk-{account}-{}", id.as_str().unwrap())
    );
    let rotated = call(&b,&mobile,json!({"op":"vault","action":"rotate","revision":1,"recovery":code,"newRecovery":replacement})).await;
    assert_eq!(rotated["revision"], 2);
    let mut stale = unlock.clone();
    stale["action"] = json!("remove");
    stale["entryId"] = id.clone();
    assert!(b.call(stale).await.is_err());
    let mut obsolete = unlock.clone();
    obsolete["revision"] = json!(2);
    assert!(b.call(obsolete).await.is_err());
    let deleted = call(
        &a,
        &owner,
        json!({"op":"vault","action":"remove","revision":2,"recovery":replacement,"entryId":id}),
    )
    .await;
    assert_eq!(deleted["entries"], json!([]));
    let mut clear = json!({"op":"vault","action":"clear","revision":3,"confirmation":"bad","spaceId":owner["spaceId"]});
    assert!(a.call(clear.clone()).await.is_err());
    clear["confirmation"] = json!(&account[account.len() - 8..]);
    assert_eq!(a.call(clear).await.unwrap()["enabled"], false);
    let state = call(&b, &mobile, status).await;
    assert_eq!(state["revision"], 4);
    assert_eq!(state["enabled"], false);
    assert_eq!(
        space.api.get("/v1/vault").await.unwrap()["ciphertext"],
        Value::Null
    );
    fn inspect(dir: &Path, forbidden: &[&str]) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                inspect(&path, forbidden);
                continue;
            }
            if let Ok(bytes) = std::fs::read(path) {
                for secret in forbidden {
                    assert!(!bytes.windows(secret.len()).any(|w| w == secret.as_bytes()));
                }
            }
        }
    }
    inspect(
        &tmp.0,
        &[mock, code.as_str().unwrap(), replacement.as_str().unwrap()],
    );
}

mod official;
mod phone_consent;
