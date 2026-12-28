use super::*;
use worldbase_lan::channel::task_link::project_scope;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs 18791"]
async fn trusted_phone_requires_the_native_decision_and_reopens_across_restarts() {
    let tmp = Temp::root();
    let tasks = Arc::new(Tasks::default());
    let desktop = Connect::at(&tmp.0.join("mac"), tasks.clone(), true, &origin());
    let phone = Connect::at(
        &tmp.0.join("phone"),
        Arc::new(crate::NoHost),
        false,
        &origin(),
    );
    let owner = setup(&desktop, "Host", "apac").await;
    let mobile = pair(&desktop, &owner, &phone, "weur").await;
    let host_id = owner["device"]["id"].as_str().unwrap();
    let phone_id = mobile["device"]["id"].as_str().unwrap();
    let args = json!({
        "op":"trustPhone", "spaceId":owner["spaceId"], "peerId":phone_id,
        "safetyCode":mobile["device"]["safetyCode"], "control":false,
        "project":project_scope("never-reveal"),
    });
    let mut wrong = args.clone();
    wrong["safetyCode"] = json!("changed");
    assert!(desktop.call(wrong).await.is_err());
    let trust = desktop.call(args.clone()).await.unwrap();
    let row = |dir: Value, id: &str| {
        dir["devices"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .unwrap()
            .clone()
    };
    let host = row(directory(&phone, &mobile, host_id).await, host_id);
    assert_eq!(host["trust"], trust);
    assert!(trust.get("shareChats").is_none());
    assert_eq!(
        row(directory(&desktop, &owner, phone_id).await, phone_id)["trust"]["shareChats"],
        false
    );
    assert_eq!(host["grant"], Value::Null);
    // No live access exists merely because an approved device came online.
    let open = json!({
        "op":"openTrustedSession", "spaceId":mobile["spaceId"], "peerId":host_id,
        "safetyCode":owner["device"]["safetyCode"], "trustVersion":trust["version"],
        "control":true, "shareTeam":true, "shareRooms":true,
    });
    let lease = phone.call(open.clone()).await.unwrap();
    assert_eq!(lease["control"], false);
    assert_eq!(lease["shareRooms"], false);
    assert_eq!(lease["shareTeam"], false);
    assert_eq!(lease["trustVersion"], trust["version"]);
    assert!(lease["expiresAt"].as_i64().unwrap() <= now() + 900);
    let mut list = json!({
        "op":"task", "spaceId":mobile["spaceId"], "peerId":host_id,
        "safetyCode":owner["device"]["safetyCode"], "version":lease["version"],
        "request":{"op":"listWithTeam"},
    });
    let mut write = list.clone();
    write["request"] = json!({"op":"command","ticket":Uuid::new_v4(),"action":"start"});
    assert!(phone.call(write.clone()).await.is_err());
    assert_eq!(
        directory(&desktop, &owner, phone_id).await["activeGrant"],
        Value::Null
    );
    let project = phone.call(list.clone()).await.unwrap();
    assert_eq!(project["shareChats"], false);
    assert_eq!(project["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(project["tasks"][0]["actions"], json!([]));
    assert!(project["tasks"][0]["ticket"].is_null());
    assert!(phone.call(write).await.is_err());
    // Simulate cold start. No tickets, slot or credentials are restored.
    desktop.shutdown().await;
    phone.shutdown().await;
    desktop.restore().await.unwrap();
    phone.restore().await.unwrap();
    let d = directory(&desktop, &owner, phone_id).await;
    assert_eq!(d["activeGrant"], Value::Null);
    assert_eq!(
        row(directory(&phone, &mobile, host_id).await, host_id)["trust"],
        trust
    );
    // A still-valid directory grant is used directly by the phone UI.
    assert_eq!(
        phone.call(list.clone()).await.unwrap()["tasks"],
        project["tasks"]
    );
    assert_eq!(phone.call(open.clone()).await.unwrap(), lease);
    let mut disconnect = list.clone();
    disconnect["request"] = json!({"op":"disconnect"});
    phone.call(disconnect).await.unwrap();
    assert!(phone.call(list.clone()).await.is_err());
    let next = phone.call(open.clone()).await.unwrap();
    assert_ne!(lease["version"], next["version"]);
    list["version"] = next["version"].clone();
    // A remote lease alone cannot restore access after a local file is
    // changed, removed or moved between profiles.
    let space = desktop
        .lookup(owner["spaceId"].as_str().unwrap())
        .await
        .unwrap();
    let path = space
        .directory
        .join(format!("phone-{}.json", project_scope(phone_id)));
    let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let mut legacy = saved.clone();
    legacy.as_object_mut().unwrap().remove("share_chats");
    crate::store::write_json_atomic(&path, &legacy).unwrap();
    assert_eq!(phone.call(list.clone()).await.unwrap()["shareChats"], false);
    for field in ["account", "host_fingerprint", "phone_fingerprint"] {
        let mut corrupt = saved.clone();
        corrupt[field] = json!("changed");
        crate::store::write_json_atomic(&path, &corrupt).unwrap();
        assert!(phone.call(list.clone()).await.is_err());
    }
    std::fs::remove_file(&path).unwrap();
    assert!(phone.call(list.clone()).await.is_err());
    // A new native decision invalidates the previous scope and generation.
    let mut control = args.clone();
    control["control"] = json!(true);
    control["shareChats"] = json!(true);
    let updated = desktop.call(control).await.unwrap();
    assert!(updated.get("shareChats").is_none());
    assert_eq!(
        row(directory(&desktop, &owner, phone_id).await, phone_id)["trust"]["shareChats"],
        true
    );
    assert!(
        row(directory(&phone, &mobile, host_id).await, host_id)["trust"]
            .get("shareChats")
            .is_none()
    );
    assert!(phone.call(list.clone()).await.is_err());
    assert!(phone.call(open.clone()).await.is_err());
    let mut reopen = open;
    reopen["trustVersion"] = updated["version"].clone();
    list["version"] = phone.call(reopen.clone()).await.unwrap()["version"].clone();
    let selected = phone.call(list.clone()).await.unwrap();
    assert_eq!(selected["shareChats"], true);
    let mut command = list.clone();
    command["request"] =
        json!({"op":"command","action":"start","ticket":selected["tasks"][0]["ticket"]});
    assert_eq!(phone.call(command.clone()).await.unwrap()["ok"], true);
    assert_eq!(tasks.0.load(Ordering::SeqCst), 1);
    call(&desktop, &owner, json!({"op":"unshare","peerId":phone_id})).await;
    assert!(!path.exists());
    assert!(phone.call(command).await.is_err());
    assert!(phone.call(list).await.is_err());
    assert!(phone.call(reopen).await.is_err());
    assert_eq!(tasks.0.load(Ordering::SeqCst), 1);
    // A damaged local approval path cannot prevent server-side revocation.
    desktop.call(args).await.unwrap();
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(desktop
        .call(json!({"op":"unshare","spaceId":owner["spaceId"],"peerId":phone_id}))
        .await
        .is_err());
    let revoked = row(directory(&phone, &mobile, host_id).await, host_id);
    assert!(revoked["grant"].is_null() && revoked["trust"].is_null());
    desktop.shutdown().await;
    phone.shutdown().await;
}
