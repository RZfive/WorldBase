//! What becomes of an instance whose certificate is not the one it is known
//! by, over the real channel.
//!
//! An instance is known by the certificate a handshake recorded, and judged
//! by what it announces. When the two disagree nothing is sent where it
//! announces, and nothing it sends is taken, until the person says it is
//! still the instance its id says it is. A request for it goes where the
//! record has it instead: the one address the instance put itself by, proving
//! itself there, and it is checked against the record there as anywhere. Then
//! the channel asks the instance itself, at an address this one knew for it
//! before, and either takes the certificate that answers there or changes
//! nothing. The same on the real channel as on the function-call channel,
//! except that here the certificate that answers is proved by a handshake,
//! and what is written down is read off the disk.

use serde_json::{json, Value};
use tokio::net::TcpStream;
use worldbase_lan::channel::PeerRequest;
use worldbase_lan::DiscoveredPeer;

use super::{
    admitted, arrived, asking, code_counted_here, group_on, link_of, listed, recorded, said,
    seen_changed, shown, under_another_certificate, written_down,
};
use crate::acceptance::{at, has_keys, text};
use crate::error::code;
use crate::messages::{self as msg};
use crate::testing::real::{Instance, Lan};

/// Alice and bob as two instances that have met over the channel, each with
/// the other written down on the disk.
async fn met(lan: &Lan) -> (Instance, Instance) {
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;
    written_down(&alice, &bob).await;
    written_down(&bob, &alice).await;
    (alice, bob)
}

/// A group alice owns and bob is in, so that what alice knows of bob is more
/// than its record: a row that says where bob can be reached. Named as the
/// tests that change bob's certificate have it.
async fn a_group_together(alice: &Instance, bob: &Instance) -> String {
    let group = group_on(alice, json!({ "name": "Before the change" })).await;
    admitted(alice, bob, &group, "成员").await;
    group
}

/// The port `instance` is at having been let go: nothing listens there.
async fn nobody_at(port: u16) {
    assert!(
        TcpStream::connect(("127.0.0.1", port)).await.is_err(),
        "something still listens on port {port}"
    );
}

#[tokio::test]
async fn an_instance_that_came_back_under_another_certificate_is_untrusted_with_the_new_code_and_nothing_is_sent_to_it(
) {
    let lan = Lan::new();
    let (alice, bob) = met(&lan).await;
    let group = a_group_together(&alice, &bob).await;
    // What alice knows bob by: the certificate it met, where it proved itself,
    // and since when.
    let was = written_down(&alice, &bob).await;
    let old_port = bob.port();

    // Bob makes itself another certificate, and listens where it did.
    under_another_certificate(&bob, old_port).await;
    assert_ne!(text(&was, "fingerprint"), bob.fingerprint());
    seen_changed(&alice, &bob).await;
    // The sight of it changes nothing: the record still says bob is the
    // certificate it met.
    assert_eq!(recorded(&alice, &bob), was);

    // Nothing is sent to it. Where the record has it and where it says it is
    // are one place here, and the certificate there is not the one recorded:
    // the connection is refused before anything leaves. The channel says why,
    // in its own words and not an answer from anybody.
    assert_eq!(alice.send(asking(&bob)).await, Err(said::untrusted()));
    // And the groups say the same of it, each in its own way.
    let seen = alice.state().await;
    let name = text(listed(&seen, &bob), "displayName").to_string();
    let invited = alice.call("invite", json!([&group, [bob.id()]])).await;
    assert_eq!(
        invited,
        json!({ "invited": 0, "errors": [format!("{name}: {}", said::UNTRUSTED_PEER)] })
    );
    let said_to_all = alice
        .call("sendMessage", json!([&group, "Anybody there?"]))
        .await;
    assert_eq!(
        at(&said_to_all, "deliveryErrors"),
        &json!([format!("{}: {}", bob.id(), said::UNTRUSTED_PEER)]),
        "{said_to_all}"
    );
    assert!(bob
        .the_group(&group)
        .messages
        .iter()
        .all(|message| message.content != "Anybody there?"));

    lan.close().await;
}

#[tokio::test]
async fn what_an_instance_under_another_certificate_sends_is_turned_away_at_the_other_end_and_kept_nowhere(
) {
    let lan = Lan::new();
    let (alice, bob) = met(&lan).await;
    let group = a_group_together(&alice, &bob).await;
    let was = written_down(&alice, &bob).await;
    let old_port = bob.port();

    under_another_certificate(&bob, old_port).await;
    seen_changed(&alice, &bob).await;

    // Bob still holds alice by the certificate it met, and alice is there
    // under it: so bob's channel sends. Alice's refuses it at the door, for
    // the certificate bob sends with is not the one alice recorded, and so
    // whoever is there is no member of the group as far as alice knows. What
    // bob is told says whose certificate alice has, and who has to act.
    let said = bob
        .call("sendMessage", json!([&group, "Is anyone there?"]))
        .await;
    assert_eq!(
        at(&said, "deliveryErrors"),
        &json!([format!(
            "{}: HTTP 401: {}",
            alice.id(),
            said::REPLACED_CERTIFICATE
        )]),
        "{said}"
    );
    assert!(alice
        .the_group(&group)
        .messages
        .iter()
        .all(|message| message.content != "Is anyone there?"));
    // Nothing came of it for what alice has written down of bob, or for what
    // it shows of him.
    assert_eq!(recorded(&alice, &bob), was);
    assert_eq!(link_of(&alice.state().await, &bob), "untrusted");

    lan.close().await;
}

#[tokio::test]
async fn trusting_an_instance_that_came_back_under_another_certificate_where_it_was_known_replaces_it_and_the_two_talk_again(
) {
    let lan = Lan::new();
    let (alice, bob) = met(&lan).await;
    let group = a_group_together(&alice, &bob).await;
    let was = written_down(&alice, &bob).await;
    let old_port = bob.port();

    under_another_certificate(&bob, old_port).await;
    seen_changed(&alice, &bob).await;

    // Alice says it is still bob. The channel asks bob itself, where alice's
    // record has it: bob answers there, under the other certificate, and that
    // is what alice knows it by from now on.
    let trusted = alice.call("trustPeer", json!([bob.id()])).await;
    assert_eq!(
        at(&trusted, "trustOutcome"),
        &json!("replaced"),
        "{trusted}"
    );
    assert_eq!(shown(&trusted, &bob, "link"), &json!("secure"));
    assert_eq!(
        shown(&trusted, &bob, "freshness"),
        &json!("identityChanged")
    );
    assert_eq!(
        shown(&trusted, &bob, "safetyCode"),
        &json!(code_counted_here(&bob.certificate()))
    );
    assert!(
        listed(&trusted, &bob).get("profileError").is_none(),
        "{}",
        listed(&trusted, &bob)
    );
    assert_ne!(text(&was, "fingerprint"), bob.fingerprint());

    // And they talk again, both ways.
    let said = alice
        .call("sendMessage", json!([&group, "Still me."]))
        .await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{said}");
    arrived(&bob, &group, "Still me.").await;
    let said = bob
        .call("sendMessage", json!([&group, "Welcome back."]))
        .await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{said}");
    arrived(&alice, &group, "Welcome back.").await;

    // The record keeps when bob was first met, and says when its certificate
    // changed and where it proved the new one.
    let record = written_down(&alice, &bob).await;
    assert_eq!(text(&record, "fingerprint"), bob.fingerprint());
    assert_eq!(text(&record, "baseUrl"), bob.origin());
    assert_eq!(text(&record, "firstSeenAt"), text(&was, "firstSeenAt"));
    assert!(!text(&record, "trustedAt").is_empty(), "{record}");
    has_keys(
        &record,
        &["baseUrl", "fingerprint", "firstSeenAt", "trustedAt"],
    );

    lan.close().await;
}

#[tokio::test]
async fn saying_an_instance_is_known_takes_its_mark_away_for_good_over_a_restart_of_this_instance()
{
    let lan = Lan::new();
    let (alice, bob) = met(&lan).await;
    let group = group_on(&alice, json!({ "name": "Still talking" })).await;
    admitted(&alice, &bob, &group, "成员").await;
    // Met for the first time, and not said to be known: that is the mark.
    let seen = alice.state().await;
    assert_eq!(shown(&seen, &bob, "freshness"), &json!("newDevice"));
    let code = shown(&seen, &bob, "safetyCode").clone();
    assert_eq!(code, json!(code_counted_here(&bob.certificate())));

    // Alice says it knows bob. The mark goes, and nothing else does.
    let known = alice.call("acknowledgePeer", json!([bob.id()])).await;
    assert!(
        listed(&known, &bob).get("freshness").is_none(),
        "{}",
        listed(&known, &bob)
    );
    assert_eq!(shown(&known, &bob, "link"), &json!("secure"));
    assert_eq!(shown(&known, &bob, "safetyCode"), &json!(code));

    // And it is written down.
    alice
        .wait_for("the knowing to be written out", || {
            recorded(&alice, &bob)
                .get("acknowledgedAt")
                .is_some_and(Value::is_string)
        })
        .await;
    let record = recorded(&alice, &bob);
    assert_eq!(text(&record, "fingerprint"), bob.fingerprint());
    assert!(!text(&record, "acknowledgedAt").is_empty(), "{record}");
    has_keys(
        &record,
        &["acknowledgedAt", "baseUrl", "fingerprint", "firstSeenAt"],
    );

    // Alice starts again the way the application restarts it: the same files,
    // and so the same id and the same certificate. The record is read back
    // off the disk, and the mark stays gone: before its list is read, and
    // after the handshake that reads it.
    let (id, fingerprint) = (alice.id(), alice.fingerprint());
    alice.stop().await;
    alice.start_afresh().await;
    assert_eq!(alice.id(), id);
    assert_eq!(alice.fingerprint(), fingerprint);
    alice
        .wait_state("bob to be listed again, unmarked", |state| {
            link_of(state, &bob) == "secure" && listed(state, &bob).get("freshness").is_none()
        })
        .await;
    alice
        .wait_for(
            "bob's list to be read by the instance started again",
            || {
                alice
                    .kept_of(&bob.id())
                    .is_some_and(|kept| kept.error.is_none())
            },
        )
        .await;
    let seen = alice.state().await;
    assert!(
        listed(&seen, &bob).get("freshness").is_none(),
        "{}",
        listed(&seen, &bob)
    );
    assert_eq!(shown(&seen, &bob, "link"), &json!("secure"));
    assert_eq!(shown(&seen, &bob, "safetyCode"), &json!(code));
    assert!(
        !text(&recorded(&alice, &bob), "acknowledgedAt").is_empty(),
        "{}",
        recorded(&alice, &bob)
    );

    // And the two still talk, both ways.
    let said = alice
        .call("sendMessage", json!([&group, "Still here."]))
        .await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{said}");
    arrived(&bob, &group, "Still here.").await;
    let said = bob.call("sendMessage", json!([&group, "So am I."])).await;
    assert_eq!(at(&said, "deliveryErrors"), &json!([]), "{said}");
    arrived(&alice, &group, "So am I.").await;

    lan.close().await;
}

#[tokio::test]
async fn trusting_an_instance_that_came_back_under_another_certificate_at_another_address_says_so()
{
    let lan = Lan::new();
    let (alice, bob) = met(&lan).await;
    let was = written_down(&alice, &bob).await;
    let old_port = bob.port();

    // Bob makes itself another certificate and listens somewhere else:
    // nowhere alice has it.
    under_another_certificate(&bob, 0).await;
    assert_ne!(
        bob.port(),
        old_port,
        "the port bob was known at was handed to it again"
    );
    nobody_at(old_port).await;
    seen_changed(&alice, &bob).await;

    // Alice says it is still bob. Where the record has it nothing answers, so
    // the channel goes by the announcement, and says that it did.
    let trusted = alice.call("trustPeer", json!([bob.id()])).await;
    assert_eq!(
        at(&trusted, "trustOutcome"),
        &json!("replaced-elsewhere"),
        "{trusted}"
    );
    assert_eq!(shown(&trusted, &bob, "link"), &json!("secure"));
    assert_eq!(
        shown(&trusted, &bob, "freshness"),
        &json!("identityChanged")
    );
    assert_eq!(
        shown(&trusted, &bob, "safetyCode"),
        &json!(code_counted_here(&bob.certificate()))
    );
    assert_eq!(shown(&trusted, &bob, "baseUrl"), &json!(bob.origin()));
    assert!(
        listed(&trusted, &bob).get("profileError").is_none(),
        "{}",
        listed(&trusted, &bob)
    );

    // Written down where it now is, by the certificate it now has, with the
    // first meeting kept.
    let record = written_down(&alice, &bob).await;
    assert_eq!(text(&record, "fingerprint"), bob.fingerprint());
    assert_eq!(text(&record, "baseUrl"), bob.origin());
    assert_eq!(text(&record, "firstSeenAt"), text(&was, "firstSeenAt"));
    assert!(!text(&record, "trustedAt").is_empty(), "{record}");

    lan.close().await;
}

#[tokio::test]
async fn trusting_an_instance_that_somebody_else_is_announcing_in_the_name_of_keeps_the_certificate_on_record_and_sends_nothing_to_the_impostor(
) {
    let lan = Lan::new();
    let (alice, bob) = met(&lan).await;
    let was = written_down(&alice, &bob).await;

    // Somebody else makes itself a certificate in bob's name and announces in
    // it, from an address of its own, while bob is where alice knows it.
    let impostor = lan.impostor(&bob, "passing-as-bob").await;
    let told = impostor.announcement(&bob);
    lan.lie(&alice, told.clone());
    let impostor_code = code_counted_here(&impostor.certificate());
    alice
        .wait_state("bob to be seen under the impostor's certificate", |state| {
            link_of(state, &bob) == "untrusted"
                && text(listed(state, &bob), "safetyCode") == impostor_code
        })
        .await;
    let seen = alice.state().await;
    assert_eq!(shown(&seen, &bob, "baseUrl"), &json!(told.base_url));

    // Alice says it is still bob. The channel asks where it knows bob first,
    // and bob answers there with the certificate on record: nothing is
    // replaced, and the impostor's certificate is not taken on the strength
    // of an announcement.
    let trusted = alice.call("trustPeer", json!([bob.id()])).await;
    assert_eq!(at(&trusted, "trustOutcome"), &json!("kept"), "{trusted}");
    // Which leaves everything as it was. Bob still cannot be talked to, for
    // the announcement still shows the impostor's certificate: no mark, and
    // the impostor's code.
    assert_eq!(shown(&trusted, &bob, "link"), &json!("untrusted"));
    assert!(
        listed(&trusted, &bob).get("freshness").is_none(),
        "{}",
        listed(&trusted, &bob)
    );
    assert_eq!(shown(&trusted, &bob, "safetyCode"), &json!(impostor_code));
    assert_eq!(impostor.handed(), 0);
    let record = recorded(&alice, &bob);
    assert_eq!(record, was);
    assert_ne!(text(&record, "fingerprint"), impostor.fingerprint());

    // Nothing goes to the impostor either. While the announcement shows a
    // certificate other than the one on record it is no word on where bob
    // is, and nobody is asked there: the request goes where bob proved itself
    // last, and bob answers it there. That changes nothing: not the record,
    // and not what bob is shown as.
    let answered = alice
        .send(asking(&bob))
        .await
        .expect("bob is where it was recorded");
    assert_eq!(answered.status, 200);
    assert_eq!(text(&answered.body, "instanceId"), bob.id().as_str());
    assert_eq!(impostor.handed(), 0);
    assert_eq!(recorded(&alice, &bob), was);
    assert_eq!(link_of(&alice.state().await, &bob), "untrusted");

    // Until bob's own announcement is heard again, over the lie.
    lan.unsay(&alice, &bob.id());
    alice
        .wait_state("bob to be bob again", |state| {
            link_of(state, &bob) == "secure"
        })
        .await;
    let seen = alice.state().await;
    assert_eq!(
        shown(&seen, &bob, "safetyCode"),
        &json!(code_counted_here(&bob.certificate()))
    );

    lan.close().await;
}

#[tokio::test]
async fn an_announcement_in_another_instance_s_name_made_with_a_certificate_that_is_the_announcer_s_own_is_invalid_and_cannot_be_trusted(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;
    let cara = lan.instance("cara").await;
    let of_bob = written_down(&alice, &bob).await;
    let of_cara = written_down(&alice, &cara).await;

    // Cara's announcement under bob's name: whoever announces there shows a
    // certificate that is somebody else's, so it says nothing of bob.
    lan.lie(
        &alice,
        DiscoveredPeer {
            certificate: cara.certificate(),
            base_url: cara.origin(),
            ..bob.announcement()
        },
    );
    alice
        .wait_state("bob to be seen as invalid", |state| {
            link_of(state, &bob) == "invalid"
        })
        .await;
    let seen = alice.state().await;
    assert!(listed(&seen, &bob).get("safetyCode").is_none(), "{seen}");
    assert!(
        listed(&seen, &bob).get("freshness").is_none(),
        "{}",
        listed(&seen, &bob)
    );
    assert_eq!(shown(&seen, &bob, "groups"), &json!([]));
    assert_eq!(shown(&seen, &bob, "baseUrl"), &json!(cara.origin()));
    assert!(alice.kept_of(&bob.id()).is_none());
    // Nobody is asked where the announcement says, for the certificate there
    // is cara's and says nothing of bob: the request goes where bob proved
    // itself last, and bob answers it there. What alice is shown of bob, and
    // what it keeps of his list, are as they were.
    let answered = alice
        .send(asking(&bob))
        .await
        .expect("bob is where it was recorded");
    assert_eq!(answered.status, 200);
    assert_eq!(text(&answered.body, "instanceId"), bob.id().as_str());
    assert!(alice.kept_of(&bob.id()).is_none());
    assert_eq!(link_of(&alice.state().await, &bob), "invalid");
    // There is no certificate there that could be bob's, so there is nothing
    // to trust.
    assert_eq!(
        alice
            .refused("trustPeer", json!([bob.id()]), msg::TRUST_NO_CERTIFICATE)
            .await,
        code::INVALID_ARGUMENT
    );
    // And nothing changed for anybody.
    assert_eq!(recorded(&alice, &bob), of_bob);
    assert_eq!(recorded(&alice, &cara), of_cara);
    assert_eq!(link_of(&alice.state().await, &cara), "secure");

    // Until bob's own announcement is heard again, over the lie.
    lan.unsay(&alice, &bob.id());
    alice
        .wait_state("bob to be bob again", |state| {
            link_of(state, &bob) == "secure"
        })
        .await;

    lan.close().await;
}

#[tokio::test]
async fn trusting_an_instance_that_is_nowhere_to_be_found_fails_and_leaves_its_record_and_its_listing_as_they_were(
) {
    let lan = Lan::new();
    let (alice, bob) = met(&lan).await;
    let was = written_down(&alice, &bob).await;
    let old_port = bob.port();

    under_another_certificate(&bob, 0).await;
    seen_changed(&alice, &bob).await;
    // And then it goes away altogether. Its last announcement outlives it for
    // a while, as one does on a network.
    let gone_port = bob.port();
    assert_ne!(gone_port, old_port);
    let code = code_counted_here(&bob.certificate());
    bob.freeze();
    bob.stop().await;
    nobody_at(gone_port).await;
    nobody_at(old_port).await;
    let told = format!("https://127.0.0.1:{gone_port}");

    // Alice says it is still bob. Nowhere answers in bob's name, so nothing
    // is taken, and the window is told why in the channel's own words.
    assert_eq!(
        alice
            .refused("trustPeer", json!([bob.id()]), said::INSTANCE_NOT_FOUND)
            .await,
        code::UNAVAILABLE
    );

    // Which leaves the listing and the record as they were.
    let seen = alice.state().await;
    assert_eq!(shown(&seen, &bob, "link"), &json!("untrusted"));
    assert_eq!(shown(&seen, &bob, "safetyCode"), &json!(code));
    assert_eq!(shown(&seen, &bob, "baseUrl"), &json!(told));
    assert!(
        listed(&seen, &bob).get("freshness").is_none(),
        "{}",
        listed(&seen, &bob)
    );
    assert_eq!(recorded(&alice, &bob), was);
    // And bob is no more to be talked to than before.
    let asked = PeerRequest::get(bob.id(), told, "/api/online-groups/profile");
    assert_eq!(alice.send(asked).await, Err(said::untrusted()));

    lan.close().await;
}
