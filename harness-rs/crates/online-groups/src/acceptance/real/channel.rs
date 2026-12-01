//! The channel under the groups, on what the groups can see of it.
//!
//! What the channel does on its own is checked where it lives. This is what
//! reaches a person through the groups: a request that is not TLS gets no
//! answer from a port the groups are served on, an instance of a version that
//! cannot talk over the channel is shown as outdated and sent nothing, and
//! this instance cannot be trusted as another identity.

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use worldbase_lan::channel::{LanError, PeerChannel, PeerRequest};
use worldbase_lan::{DiscoveredPeer, DiscoveryGroupSummary};

use super::{code_counted_here, entry_of, find, listed, recorded, said, written_down};
use crate::acceptance::{at, list, text};
use crate::error::code;
use crate::messages as msg;
use crate::testing::real::{Instance, Lan, WAIT_AS_LONG_AS};

#[tokio::test]
async fn a_request_in_plain_text_to_a_channel_port_is_answered_with_nothing() {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;

    // Not a word of TLS: the request line and the headers of an ordinary HTTP
    // request, to the port alice's groups are served on.
    let mut plain = TcpStream::connect(("127.0.0.1", alice.port()))
        .await
        .unwrap_or_else(|error| panic!("nothing listens where alice's channel does: {error}"));
    let request = b"GET /api/online-groups/profile HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
    plain
        .write_all(request)
        .await
        .unwrap_or_else(|error| panic!("the request could not be written: {error}"));
    let mut answered = Vec::new();
    // Either the connection is closed or it is left open and says nothing;
    // which of the two is the channel's business. That no byte of an answer
    // comes is what the groups depend on.
    let came = tokio::time::timeout(WAIT_AS_LONG_AS, plain.read_to_end(&mut answered)).await;
    assert!(
        answered.is_empty(),
        "a request in plain text was answered ({came:?}): {}",
        String::from_utf8_lossy(&answered)
    );
    // And the channel is as it was.
    assert!(alice.channel().status().listening);

    // Over TLS the same request is answered, and with what only this instance
    // can say: its own id, and none of the groups it keeps.
    let (status, body) = bob
        .request(
            &alice,
            PeerRequest::get("", "", "/api/online-groups/profile"),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(text(&body, "instanceId"), alice.id());
    assert_eq!(at(&body, "groups"), &json!([]));

    lan.close().await;
}

#[tokio::test]
async fn an_instance_that_announces_without_a_certificate_is_outdated_and_nothing_is_sent_to_it_even_what_its_announcement_says(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    // Where the old version says it is. Nothing listens there but this, to
    // show that nothing arrives: asked of it, and never waited on.
    let nowhere = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap_or_else(|error| panic!("a port for the test could not be had: {error}"));
    nowhere
        .set_nonblocking(true)
        .unwrap_or_else(|error| panic!("the port cannot be asked without waiting: {error}"));
    let address = nowhere
        .local_addr()
        .unwrap_or_else(|error| panic!("the port is not known: {error}"));
    // An announcement of the version before the channel: a plain address, no
    // certificate, and the groups still said in it.
    let old_id = "worldbase-before-tls";
    lan.lie(
        &alice,
        DiscoveredPeer {
            instance_id: old_id.to_string(),
            display_name: "Old WorldBase".to_string(),
            role: String::new(),
            avatar: String::new(),
            background: String::new(),
            tags: Vec::new(),
            base_url: format!("http://{address}"),
            app_version: "1.0.0".to_string(),
            hostname: "old".to_string(),
            capabilities: Vec::new(),
            certificate: String::new(),
            groups: vec![DiscoveryGroupSummary {
                id: "said-in-the-announcement".to_string(),
                name: "Not to be shown".to_string(),
                icon: None,
                member_count: 3,
                owner_name: "Somebody".to_string(),
                join_policy: "open".to_string(),
            }],
            address: "127.0.0.1".to_string(),
            last_seen_at: crate::text::now_iso(),
            online: true,
            link: None,
        },
    );

    // Shown as one that cannot be talked to, and with none of what it says
    // of itself taken: no code, for there is no certificate to count one
    // off; no groups, for those are read over the channel or not at all.
    let seen = alice.state().await;
    let old = entry_of(&seen, old_id).unwrap_or_else(|| panic!("{old_id} is not listed"));
    assert_eq!(at(old, "link"), &json!("outdated"));
    assert_eq!(at(old, "groups"), &json!([]));
    assert!(old.get("safetyCode").is_none(), "{old}");
    assert!(old.get("profileError").is_none(), "{old}");
    assert!(alice.kept_of(old_id).is_none());

    // Nothing is sent to it: not a request for its list, which the channel
    // refuses before anything leaves, and not a request to join a group that
    // its announcement says it has.
    let asked = PeerRequest::get(
        old_id,
        format!("http://{address}"),
        "/api/online-groups/profile",
    );
    assert_eq!(alice.send(asked).await, Err(said::outdated()));
    assert!(
        !heard(&nowhere),
        "something was sent to where the old version says it is"
    );
    assert_eq!(
        alice
            .refused(
                "requestJoin",
                json!([old_id, "said-in-the-announcement"]),
                "对方的 WorldBase 版本过旧，不支持加密通信，无法互通。请让对方升级。",
            )
            .await,
        code::UNAVAILABLE
    );
    assert!(
        !heard(&nowhere),
        "something was sent to where the old version says it is"
    );

    lan.close().await;
}

#[tokio::test]
async fn this_instance_cannot_be_trusted_as_a_new_identity_nor_made_known_to_itself_and_nothing_changes_when_someone_tries(
) {
    let lan = Lan::new();
    let alice = lan.instance("alice").await;
    let bob = lan.instance("bob").await;
    written_down(&alice, &bob).await;

    // How things are: this instance and its own code, and bob as listed and
    // as recorded.
    let id = alice.id();
    let seen = alice.state().await;
    assert_eq!(text(&seen, "identity.instanceId"), id);
    let own_code = code_counted_here(&alice.certificate());
    assert_eq!(text(&seen, "discovery.local.safetyCode"), own_code);
    let bob_as_listed = how_listed(&seen, &bob);
    assert_eq!(at(&bob_as_listed, "link"), &json!("secure"));
    assert_eq!(at(&bob_as_listed, "freshness"), &json!("newDevice"));
    assert_eq!(
        at(&bob_as_listed, "safetyCode"),
        &json!(code_counted_here(&bob.certificate()))
    );
    let bob_as_recorded = recorded(&alice, &bob);
    let own_record = recorded(&alice, &alice);
    let written = written_down_count(&alice);

    // The groups refuse, for there is no other instance here to trust: this
    // one is never in its own list, and so has no certificate shown that
    // could be taken for a new one.
    assert_eq!(
        alice
            .refused("trustPeer", json!([id]), msg::TRUST_NO_CERTIFICATE)
            .await,
        code::INVALID_ARGUMENT
    );
    // And the channel says whose instance it is.
    assert_eq!(
        alice.channel().retrust(&id, "").await,
        Err(LanError::Internal {
            message: said::OWN_INSTANCE.to_string(),
        })
    );
    // Saying it is known needs nothing to be done, and nothing fails.
    alice.call("acknowledgePeer", json!([id])).await;

    // Afterwards nothing is changed: not this instance, not how bob is
    // listed or recorded, and nothing more written down than was.
    let seen = alice.state().await;
    assert_eq!(text(&seen, "identity.instanceId"), id);
    assert!(
        find(&seen, &alice).is_none(),
        "{}",
        at(&seen, "discovery.peers")
    );
    assert_eq!(list(&seen, "discovery.peers").len(), 1);
    assert_eq!(text(&seen, "discovery.local.safetyCode"), own_code);
    assert_eq!(how_listed(&seen, &bob), bob_as_listed);
    assert_eq!(recorded(&alice, &bob), bob_as_recorded);
    assert_eq!(recorded(&alice, &alice), own_record);
    assert_eq!(written_down_count(&alice), written);

    lan.close().await;
}

/// Whether a connection has been made to `there` by now, without waiting
/// for one: asked after a call that must not have sent anything has returned,
/// so that a connection it had made would be there.
fn heard(there: &std::net::TcpListener) -> bool {
    there.accept().is_ok()
}

/// How `of` is listed, in what a trusting or a knowing would change: how it
/// may be talked to, its code, its mark, and where it says it is.
fn how_listed(state: &Value, of: &Instance) -> Value {
    let entry = listed(state, of);
    json!({
        "link": at(entry, "link"),
        "safetyCode": at(entry, "safetyCode"),
        "freshness": at(entry, "freshness"),
        "baseUrl": at(entry, "baseUrl"),
    })
}

/// How many instances a channel has written down, itself among them.
fn written_down_count(instance: &Instance) -> usize {
    at(&instance.record(), "peers")
        .as_object()
        .map_or(0, serde_json::Map::len)
}
