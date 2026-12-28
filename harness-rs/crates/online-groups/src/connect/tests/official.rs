use super::*;
use crate::types::AccessRole;

fn snapshot(me: &str, id: &str) -> Value {
    json!({"officialGroups":[{
        "groupId": id, "name":"", "ownerAccountId":"one", "role":"owner",
        "ownerPeerId":"first-desktop", "createdAt":now()-60, "accessToken":"a".repeat(64),
        "members":[
            {"accountId":"one","accountName":"Owner","role":"owner","devices":[
                {"peerId":"first-desktop","name":"A","safetyCode":"ABCD"},
                {"peerId":me,"name":"B","safetyCode":"DEF0"}
            ]},
            {"accountId":"two","accountName":"Guest","role":"member","devices":[]}
        ]
    }]})
}

#[tokio::test]
async fn a_directory_restores_roles_without_overwriting_local_messages_or_leaking_credentials() {
    let tmp = Temp::root();
    let groups = OnlineGroups::open(OpenOptions {
        data_dir: tmp.0.clone(),
        host: Arc::new(crate::NoHost),
    })
    .unwrap();
    let me = groups.instance_id();
    let created = groups
        .dispatch("create", json!([{"name":"Original"}]))
        .await
        .unwrap();
    let id = created["id"].as_str().unwrap();
    groups
        .dispatch("sendMessage", json!([id, "Local message"]))
        .await
        .unwrap();
    let set = |data: &mut Value| account_groups::install(&groups.shared, data, "one", me, "DEF0");
    let prior = groups.shared.require_group(id).unwrap();
    groups.shared.with_state(|s| s.awaiting_directory = true);
    assert!(set(&mut json!({})).is_err());
    assert!(groups.shared.require_group(id).is_err());
    assert!(groups.shared.list_groups().is_empty());
    assert!(groups.shared.persist(&prior).is_err());
    let mut next = snapshot(me, id);
    next["officialGroups"][0]["unknownSecret"] = json!("do-not-forward");
    next["members"] = json!([{"peerId":"poisoned"}]);
    let fill = set(&mut next).unwrap();
    assert_eq!(fill, vec![(id.to_owned(), "Original".to_owned())]);
    assert!(!next.to_string().contains("accessToken"));
    assert!(!next.to_string().contains("do-not-forward"));
    assert!(!next.to_string().contains("poisoned"));
    assert_eq!(next["members"].as_array().unwrap().len(), 2);
    let old = groups.shared.require_group(id).unwrap();
    assert_eq!(old.name, "Original");
    assert_eq!(old.access_role, AccessRole::Owner);
    assert_eq!(old.messages.len(), 1);
    assert!(old.invite_token.is_empty());
    assert!(!old.view().to_string().contains(&old.access_token));
    let mut update = snapshot(me, id);
    update["officialGroups"][0]["name"] = json!("Restored");
    update["officialGroups"][0]["accessToken"] = json!("b".repeat(64));
    set(&mut update).unwrap();
    let refreshed = groups.shared.require_group(id).unwrap();
    assert_eq!(refreshed.messages, old.messages);
    assert_eq!(refreshed.name, "Restored");
    assert!(groups.shared.persist(&old).is_err());
    let mut stale = refreshed.clone();
    stale.members.clear();
    stale.name = "do-not-restore".to_owned();
    let saved = groups.shared.persist(&stale).unwrap();
    assert_eq!(saved.name, refreshed.name);
    assert_eq!(saved.members, refreshed.members);

    // A full group parks this device. It cannot read or sync the room
    // until a seat returns, even if a previous local snapshot still exists.
    let mut waiting = json!({"officialGroups":[],"groupWaitlist":[{"groupId":id,"name":"Restored","reason":"device_capacity"}]});
    set(&mut waiting).unwrap();
    assert!(groups.shared.require_group(id).is_err());
    assert!(groups.shared.stored_group(id).is_none());
    assert!(groups.shared.list_groups().is_empty());
    set(&mut snapshot(me, id)).unwrap();
    assert_eq!(
        groups.shared.require_group(id).unwrap().messages,
        old.messages
    );

    let mut foreign = snapshot(me, id);
    foreign["officialGroups"][0]["role"] = json!("member");
    assert!(set(&mut foreign).is_err());
    let mut bad = snapshot(me, id);
    bad["officialGroups"][0]["members"][0]["devices"][1]["safetyCode"] = json!("other");
    assert!(set(&mut bad).is_err());
    assert!(set(&mut json!({})).is_err());
    assert_eq!(
        groups.shared.require_group(id).unwrap().messages,
        old.messages
    );
    set(&mut json!({"officialGroups":[]})).unwrap();
    assert!(groups.shared.require_group(id).is_err());
    assert!(groups.shared.persist(&saved).is_err());
}

#[tokio::test]
async fn an_offline_owner_with_no_bound_device_keeps_the_group() {
    let tmp = Temp::root();
    let groups = OnlineGroups::open(OpenOptions {
        data_dir: tmp.0.clone(),
        host: Arc::new(crate::NoHost),
    })
    .unwrap();
    let me = groups.instance_id();
    let mut next = snapshot(me, "group-id");
    let entry = &mut next["officialGroups"][0];
    entry["role"] = json!("member");
    entry["members"][0]["devices"] = json!([]);
    entry["members"][1]["devices"] = json!([{"peerId":me,"name":"Phone","safetyCode":"DEF0"}]);
    account_groups::install(&groups.shared, &mut next, "two", me, "DEF0").unwrap();
    let record = groups.shared.require_group("group-id").unwrap();
    assert_eq!(record.access_role, AccessRole::Member);
    assert_eq!(record.owner_peer_id, "first-desktop");
    assert_eq!(record.members.len(), 1);
    assert!(record.messages.is_empty());
    assert_eq!(
        next["officialGroups"][0]["members"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires local worldbase-admin/scripts/connect-fixture.mjs"]
async fn host_offline_invites_account_restore_and_removal_never_grant_task_access() {
    let tmp = Temp::root();
    let client = |name: &str, is_desktop: bool| {
        Connect::at(
            &tmp.0.join(name),
            Arc::new(crate::NoHost),
            is_desktop,
            &origin(),
        )
    };
    let host = client("host", true);
    let phone = client("phone", false);
    let other = client("other", false);
    let secondary = client("secondary", true);
    let guest = client("guest", true);
    let owner = setup(&host, "Owner", "apac").await;
    directory(&host, &owner, "").await;
    let a = setup(&phone, "Remote A", "weur").await;
    let b = setup(&other, "Remote B", "wnam").await;
    let c = setup(&guest, "Guest", "apac").await;
    for (peer, who) in [(&phone, &a), (&other, &b), (&guest, &c)] {
        directory(peer, who, "").await;
    }
    let create = json!({"op":"groups","action":"create","args":[{"name":"Offline"}]});
    let id = call(&host, &owner, create.clone()).await["id"].clone();
    let sidebar = call(
        &host,
        &owner,
        json!({"op":"groups","action":"sidebar","args":[id]}),
    )
    .await;
    assert_eq!(sidebar[0]["name"], "Offline");
    assert_eq!(sidebar[0]["unreadCount"], 0);
    assert_eq!(sidebar[0].get("messages"), None);
    assert_eq!(sidebar[0].get("accessToken"), None);
    let member = pair(&host, &owner, &secondary, "weur").await;
    wait_room(&secondary, &member, &id, "owner").await;
    let link = call(&secondary,&member,json!({"op":"link","purpose":"group","groupId":id,"maxUses":2,"seconds":60,"approvalRequired":false})).await;
    let review = call(&host,&owner,json!({"op":"link","purpose":"group","groupId":id,"seconds":900,"maxUses":2,"approvalRequired":true})).await;
    let revoked = call(
        &host,
        &owner,
        json!({"op":"link","purpose":"group","groupId":id,"maxUses":5}),
    )
    .await;
    call(
        &secondary,
        &member,
        json!({"op":"revokeGroupLink","groupId":id,"linkId":revoked["id"]}),
    )
    .await;
    assert!(phone
        .call(json!({"spaceId":a["spaceId"],"op":"claim","purpose":"group","code":revoked["code"]}))
        .await
        .is_err());
    call(&host, &owner, json!({"op":"logout"})).await;
    secondary.shutdown().await;
    let claim = json!({"op":"claim","purpose":"group","code":link["code"]});
    for (peer, who) in [(&phone, &a), (&other, &b)] {
        let result = call(peer, who, claim.clone()).await;
        assert_eq!(result["pending"], false);
        assert_eq!(result["groupId"], id);
        wait_room(peer, who, &id, "member").await;
        let table = directory(peer, who, "").await;
        assert_eq!(table["groupQuota"]["used"], 0);
        assert_eq!(table["groupInvites"], json!([]));
        assert!(table["devices"]
            .as_array()
            .unwrap()
            .iter()
            .all(|d| d["accountId"] == who["account"]["id"]));
        assert!(peer
            .call(json!({"spaceId":who["spaceId"],"op":"link","purpose":"group","groupId":id}))
            .await
            .is_err());
        assert!(peer
            .call(json!({"spaceId":who["spaceId"],"op":"groups","action":"delete","args":[id]}))
            .await
            .is_err());
    }
    assert_eq!(call(&phone, &a, claim.clone()).await["alreadyMember"], true);
    assert!(guest
        .call(json!({"spaceId":c["spaceId"],"op":"claim","purpose":"group","code":link["code"]}))
        .await
        .is_err());
    let request = call(
        &guest,
        &c,
        json!({"op":"claim","purpose":"group","code":review["code"]}),
    )
    .await;
    assert_eq!(request["pending"], true);
    assert!(directory(&guest, &c, "").await["officialGroups"]
        .as_array()
        .unwrap()
        .is_empty());
    wait_room(&secondary, &member, &id, "owner").await;
    assert_eq!(
        decide(&secondary, &member, &request).await["accountMembership"],
        true
    );
    wait_room(&guest, &c, &id, "member").await;
    assert!(secondary.call(json!({"spaceId":member["spaceId"],"op":"removeMember","groupId":id,"accountId":member["account"]["id"]})).await.is_err());
    call(
        &secondary,
        &member,
        json!({"op":"removeMember","groupId":id,"accountId":a["account"]["id"]}),
    )
    .await;
    assert!(directory(&phone, &a, "").await["officialGroups"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(phone.call(json!({"spaceId":a["spaceId"],"op":"groups","action":"sendMessage","args":[id,"removed"]})).await.is_err());
    for _ in 0..2 {
        call(&secondary, &member, create.clone()).await;
    }
    assert_eq!(
        directory(&secondary, &member, "").await["groupQuota"],
        json!({"used":3,"limit":3})
    );
    assert!(secondary.call(json!({"spaceId":member["spaceId"],"op":"groups","action":"create","args":[{"name":"Fourth"}]})).await.is_err());
    // The account owner can disband from another device, but a member
    // leaving the same group must keep the remaining accounts intact.
    call(
        &guest,
        &c,
        json!({"op":"groups","action":"leave","args":[id]}),
    )
    .await;
    assert!(directory(&guest, &c, "").await["officialGroups"]
        .as_array()
        .unwrap()
        .is_empty());
    wait_room(&secondary, &member, &id, "owner").await;
    call(
        &secondary,
        &member,
        json!({"op":"groups","action":"delete","args":[id]}),
    )
    .await;
    assert_eq!(
        directory(&secondary, &member, "").await["groupQuota"],
        json!({"used":2,"limit":3})
    );
    assert!(directory(&other, &b, "").await["officialGroups"]
        .as_array()
        .unwrap()
        .is_empty());
    for hub in [&secondary, &host, &phone, &other, &guest] {
        hub.shutdown().await;
    }
}
