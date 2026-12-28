//! Answering the requests other instances send: which handler each path goes
//! to, with whoever sent it.
//!
//! This is the whole of what the TypeScript router did. The channel has
//! already settled who sent a request, by the certificate on the connection;
//! from here on that is the only way a handler learns it. A path is matched
//! the way Express matched it, so that nothing is answered differently for
//! being spelled with another case or an optional trailing slash.
//!
//! Whatever goes wrong is answered, never given up on. A handler's refusal
//! goes back in its own words with the status those words always had.
//! Anything else went wrong on this side, and the other instance is told only
//! that: the reason goes to the log.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use worldbase_lan::channel::{PeerRequest, PeerResponse};

use super::service::Shared;
use crate::error::GroupResult;
use crate::messages::{self as msg, to_peer};
use crate::text::trim;

/// Everything is served under this path.
const ROOT: &str = "/api/online-groups";

/// What a request is for, with what its path named: a group, a delegation or
/// a file, unescaped.
#[derive(Debug, PartialEq, Eq)]
enum Target {
    Profile,
    Invitations,
    JoinRequests,
    JoinResponses,
    JoinRequestDecided(String),
    AcceptInvite(String),
    Snapshot(String),
    Changes(String),
    InviteToken(String),
    AccessRole(String),
    Settings(String),
    Messages(String),
    Receipts(String),
    Reactions(String),
    Members(String),
    MemberRemoval(String),
    Delete(String),
    Delegations(String),
    DelegationDecision(String, String),
    Attachment(String, String),
}

fn group_scope(target: &Target) -> Option<&String> {
    match target {
        Target::AcceptInvite(id)
        | Target::Snapshot(id)
        | Target::Changes(id)
        | Target::InviteToken(id)
        | Target::AccessRole(id)
        | Target::Settings(id)
        | Target::Messages(id)
        | Target::Receipts(id)
        | Target::Reactions(id)
        | Target::Members(id)
        | Target::MemberRemoval(id)
        | Target::Delete(id)
        | Target::Delegations(id)
        | Target::JoinRequestDecided(id)
        | Target::DelegationDecision(id, _)
        | Target::Attachment(id, _) => Some(id),
        _ => None,
    }
}

/// A device may share a computer or a second group with a removed member.
/// Enforce the authoritative group roster on both directions, including sends.
pub(crate) fn authorized(channel: &dyn crate::PeerChannel, request: &PeerRequest) -> bool {
    if !channel.is_connect() {
        return true;
    }
    let Ok(Some(route)) = target(&request.method, &request.path) else {
        return false;
    };
    let id = match &route {
        Target::Invitations => request.body.as_ref().and_then(|v| v["groupId"].as_str()),
        _ => group_scope(&route).map(String::as_str),
    };
    id.is_some_and(|group| channel.allows_group(&request.peer_id, group))
}

/// Include mutable receipts and reactions so their changes also reconcile.
/// This is a bounded change detector, never an authentication credential.
pub(crate) fn message_key(message: &Value) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(message.to_string().as_bytes());
    format!("{:016x}", u64::from_be_bytes(hash[..8].try_into().unwrap()))
}

/// Answers one request. Always with an answer: the instance that asked is
/// waiting, and a dropped request is a connection failure to it with nothing
/// to go on.
pub(crate) async fn route(shared: Arc<Shared>, request: PeerRequest) -> PeerResponse {
    // Whoever sent it is what the certificate said. Without that nothing is
    // answered: there is no request that may act as nobody.
    let actor = request.peer_id.as_str();
    if trim(actor).is_empty() {
        return PeerResponse {
            status: 401,
            body: json!({ "error": msg::PEER_UNVERIFIED }),
        };
    }
    // A first-time paired device has not yet been pinned by mTLS. Establish
    // both pins before authorizing tasks without asking for a public profile.
    if request.method == "GET"
        && request.path == "/api/online-groups/connect/verify"
        && shared.channel().is_some_and(|c| {
            c.is_connect()
                && c.peers().iter().any(|p| {
                    p.peer.instance_id == actor
                        && p.safety_code.is_some()
                        && p.safety_code == request.sender_safety_code
                })
        })
    {
        return PeerResponse::ok(json!({"ok":true}));
    }
    let target = match target(&request.method, &request.path) {
        Ok(Some(target)) => target,
        Ok(None) => {
            return PeerResponse {
                status: 404,
                body: json!({ "error": unknown(&request.method, &request.path) }),
            }
        }
        Err(message) => {
            return PeerResponse {
                status: 400,
                body: json!({ "error": message }),
            }
        }
    };
    // Apply the authority rule after route decoding, including case-insensitive
    // paths and percent-encoded group IDs accepted by the original API.
    let group_id = group_scope(&target);
    if let Some(channel) = shared.channel().filter(|c| c.is_connect()) {
        // Account membership and roles come only from the authenticated
        // directory. A peer may exchange messages, never edit that roster.
        let membership_change = !matches!(
            target,
            Target::Snapshot(_)
                | Target::Changes(_)
                | Target::Messages(_)
                | Target::Receipts(_)
                | Target::Reactions(_)
                | Target::Attachment(_, _)
        ) && shared.with_state(|s| s.account_groups.is_some());
        if membership_change
            || shared.with_state(|s| s.awaiting_directory)
            || !authorized(channel.as_ref(), &request)
        {
            return PeerResponse {
                status: 403,
                body: json!({"error":"此设备未获准访问该群"}),
            };
        }
    }
    if request.method.eq_ignore_ascii_case("POST")
        && group_id
            .and_then(|id| shared.stored_group(id))
            .is_some_and(|g| g.hosted)
    {
        return PeerResponse {
            status: 403,
            body: json!({"error":"托管群只能通过服务器更新"}),
        };
    }
    // Where there was no body there is an empty one, as there was for the
    // handlers before. The token is what the channel read off the request,
    // and nothing where it read none.
    let body = request.body.clone().unwrap_or_else(|| json!({}));
    let token = request.access_token.clone().unwrap_or_default();
    let token = token.as_str();
    let outcome = match target {
        Target::Profile => shared.public_profile(),
        Target::Invitations => {
            shared
                .incoming_invitation(&body, actor, request.sender_safety_code.as_deref())
                .await
        }
        Target::JoinRequests => {
            shared
                .incoming_join_request(&body, actor, request.sender_safety_code.as_deref())
                .await
        }
        Target::JoinResponses => shared.join_response(&body, actor),
        Target::JoinRequestDecided(group_id) => {
            shared.incoming_join_request_decided(&group_id, token, &body, actor)
        }
        Target::AcceptInvite(group_id) => shared.accept_invite(&group_id, &body, actor).await,
        // Asking for a copy of a group is the reading of a member that fell
        // behind, and the one answer of this instance that needs a status of
        // its own: see [`answer_snapshot`].
        Target::Snapshot(group_id) => return answer_snapshot(&shared, &group_id, token, actor),
        Target::Changes(group_id) => {
            let mut result = answer_snapshot(&shared, &group_id, token, actor);
            if let Some(messages) = result.body["group"]
                .get_mut("messages")
                .and_then(Value::as_array_mut)
            {
                let known = body["known"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .take(crate::types::MAX_MESSAGES_PER_GROUP)
                    .filter_map(Value::as_str)
                    .collect::<std::collections::HashSet<_>>();
                messages.retain(|m| !known.contains(message_key(m).as_str()));
            }
            return result;
        }
        Target::InviteToken(group_id) => shared.invite_token_request(&group_id, token, actor),
        Target::AccessRole(group_id) => wrapped(
            "group",
            shared.incoming_access_role(&group_id, token, &body, actor),
        ),
        Target::Settings(group_id) => wrapped(
            "group",
            shared.incoming_group_settings(&group_id, token, &body, actor),
        ),
        Target::Reactions(group_id) => shared.incoming_reaction(&group_id, token, &body, actor),
        Target::Receipts(group_id) => shared.incoming_receipts(&group_id, token, &body, actor),
        Target::Messages(group_id) => shared.incoming_message(&group_id, token, &body, actor),
        Target::Members(group_id) => wrapped(
            "group",
            shared.incoming_member(&group_id, token, &body, actor),
        ),
        Target::MemberRemoval(group_id) => wrapped(
            "group",
            shared.member_removal(&group_id, token, &body, actor).await,
        ),
        Target::Delete(group_id) => shared.remote_group_delete(&group_id, token, &body, actor),
        Target::Delegations(group_id) => wrapped(
            "delegation",
            shared.incoming_delegation(&group_id, token, &body, actor),
        ),
        Target::DelegationDecision(group_id, delegation_id) => {
            // The id in the path is the one decided on, whatever the body
            // says.
            let mut payload = spread(&body);
            payload.insert("delegationId".to_string(), json!(delegation_id));
            wrapped(
                "group",
                shared.incoming_delegation_decision(
                    &group_id,
                    token,
                    &Value::Object(payload),
                    actor,
                ),
            )
        }
        Target::Attachment(group_id, attachment_id) => {
            shared.attachment_download(&group_id, token, &attachment_id, actor)
        }
    };
    answered(outcome)
}

/// What a request for a copy of a group is answered with.
///
/// A copy is only given to a member, and the token is the whole group's: an
/// instance the owner has taken out still holds one. It is told so by a status
/// of its own, 410, with the moment it happened, so that it knows the group is
/// not gone (404) and that it is not waiting for the owner to catch up (403):
/// it keeps its copy under `archive/` and lets the group go. Where the asking
/// instance is not named in the removal record, the answer is the one it
/// always was.
fn answer_snapshot(
    shared: &Arc<Shared>,
    group_id: &str,
    access_token: &str,
    actor: &str,
) -> PeerResponse {
    shared.read_if_due(group_id);
    if let Some(removed_at) = shared.removal_answered(group_id, access_token, actor) {
        return PeerResponse {
            status: 410,
            body: json!({
                "error": msg::to_peer::REMOVED_FROM_GROUP,
                "removedAt": removed_at,
            }),
        };
    }
    answered(shared.group_snapshot(group_id, access_token, actor))
}

/// Puts a handler's answer under a key, as the router did for the handlers
/// whose answer is a group or a delegation.
fn wrapped(key: &str, outcome: GroupResult<Value>) -> GroupResult<Value> {
    outcome.map(|value| json!({ key: value }))
}

/// What goes back for what a handler returned.
fn answered(outcome: GroupResult<Value>) -> PeerResponse {
    match outcome {
        Ok(body) => PeerResponse { status: 200, body },
        Err(error) if to_peer::is_refusal(&error.message) => PeerResponse {
            status: to_peer::status_for_error(&error.message),
            body: json!({ "error": error.message }),
        },
        Err(error) => {
            tracing::error!(
                code = %error.code,
                message = %error.message,
                "online groups: a request from another instance could not be answered"
            );
            PeerResponse {
                status: 500,
                body: json!({ "error": msg::PEER_INTERNAL }),
            }
        }
    }
}

/// What the router said of a path it had nothing for.
fn unknown(method: &str, path: &str) -> String {
    format!("Cannot {method} {path}")
}

/// `{ ...body }` for a body that is an object, an array or neither.
fn spread(body: &Value) -> Map<String, Value> {
    match body {
        Value::Object(fields) => fields.clone(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(index, item)| (index.to_string(), item.clone()))
            .collect(),
        _ => Map::new(),
    }
}

/// Matches a method and a path, as Express matched them: under [`ROOT`],
/// case-insensitively, with an optional trailing slash, and a `:param` being
/// one non-empty stretch of path.
///
/// The match is made on the path as it came, still escaped. Only what a
/// `:param` caught is unescaped, and one that does not unescape is the single
/// thing answered before any handler runs.
fn target(method: &str, path: &str) -> Result<Option<Target>, String> {
    let route = path.split('?').next().unwrap_or(path);
    let Some(rest) = strip_root(route) else {
        return Ok(None);
    };
    // `/a/b` is `a` and `b`; nothing and `/` are no segment at all. One
    // trailing slash is allowed everywhere and is no segment either.
    let mut segments: Vec<&str> = rest.split('/').skip(1).collect();
    if segments.len() > 1 && segments.last() == Some(&"") {
        segments.pop();
    }
    let is = |name: &str| method.eq_ignore_ascii_case(name);
    let one = |shape: &[&str]| catch(&segments, shape).and_then(only);
    let two = |shape: &[&str]| catch(&segments, shape).and_then(both);

    if is("GET") {
        if catch(&segments, &["profile"]).is_some() {
            return Ok(Some(Target::Profile));
        }
        if let Some(group_id) = one(&[":groupId", "snapshot"]) {
            return Ok(Some(Target::Snapshot(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "invite-token"]) {
            return Ok(Some(Target::InviteToken(group_id?)));
        }
        if let Some(caught) = two(&[":groupId", "files", ":attachmentId"]) {
            let (group_id, attachment_id) = caught?;
            return Ok(Some(Target::Attachment(group_id, attachment_id)));
        }
    } else if is("POST") {
        if let Some(group_id) = one(&[":groupId", "changes"]) {
            return Ok(Some(Target::Changes(group_id?)));
        }
        if catch(&segments, &["invitations"]).is_some() {
            return Ok(Some(Target::Invitations));
        }
        if catch(&segments, &["join-requests"]).is_some() {
            return Ok(Some(Target::JoinRequests));
        }
        if catch(&segments, &["join-responses"]).is_some() {
            return Ok(Some(Target::JoinResponses));
        }
        if let Some(group_id) = one(&[":groupId", "join-requests", "decided"]) {
            return Ok(Some(Target::JoinRequestDecided(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "accept-invite"]) {
            return Ok(Some(Target::AcceptInvite(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "members", "access-role"]) {
            return Ok(Some(Target::AccessRole(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "settings"]) {
            return Ok(Some(Target::Settings(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "reactions"]) {
            return Ok(Some(Target::Reactions(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "receipts"]) {
            return Ok(Some(Target::Receipts(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "messages"]) {
            return Ok(Some(Target::Messages(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "members"]) {
            return Ok(Some(Target::Members(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "members", "remove"]) {
            return Ok(Some(Target::MemberRemoval(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "delete"]) {
            return Ok(Some(Target::Delete(group_id?)));
        }
        if let Some(group_id) = one(&[":groupId", "delegations"]) {
            return Ok(Some(Target::Delegations(group_id?)));
        }
        if let Some(caught) = two(&[":groupId", "delegations", ":delegationId", "decision"]) {
            let (group_id, delegation_id) = caught?;
            return Ok(Some(Target::DelegationDecision(group_id, delegation_id)));
        }
    }
    Ok(None)
}

/// Whether the segments are exactly `shape`: a word in the shape is matched
/// as such, without regard to case, and a `:param` catches one non-empty
/// segment. Returns what the params caught, in order.
fn catch<'a>(segments: &[&'a str], shape: &[&str]) -> Option<Vec<&'a str>> {
    if segments.len() != shape.len() {
        return None;
    }
    let mut caught = Vec::new();
    for (found, part) in segments.iter().zip(shape) {
        if part.starts_with(':') {
            if found.is_empty() {
                return None;
            }
            caught.push(*found);
        } else if !found.eq_ignore_ascii_case(part) {
            return None;
        }
    }
    Some(caught)
}

/// The one thing a shape with one `:param` caught, unescaped.
fn only(caught: Vec<&str>) -> Option<Result<String, String>> {
    match caught.as_slice() {
        [one] => Some(decode(one)),
        _ => None,
    }
}

/// The two things a shape with two `:param`s caught, unescaped.
fn both(caught: Vec<&str>) -> Option<Result<(String, String), String>> {
    match caught.as_slice() {
        [one, two] => Some(match (decode(one), decode(two)) {
            (Ok(one), Ok(two)) => Ok((one, two)),
            (Err(message), _) | (_, Err(message)) => Err(message),
        }),
        _ => None,
    }
}

/// The path after [`ROOT`], starting with a slash or nothing at all, or
/// `None` for a path somewhere else.
fn strip_root(route: &str) -> Option<&str> {
    // Taken by `get`, not `split_at`: a path is whoever sent it spelling, and
    // cutting one where this crate's own root would end could land inside a
    // character of some other path.
    let head = route.get(..ROOT.len())?;
    if !head.eq_ignore_ascii_case(ROOT) {
        return None;
    }
    let rest = &route[ROOT.len()..];
    if !rest.is_empty() && !rest.starts_with('/') {
        return None;
    }
    Some(rest)
}

/// `decodeURIComponent`, or the words Express answered with for a text that
/// does not unescape.
fn decode(escaped: &str) -> Result<String, String> {
    let failed = || format!("Failed to decode param '{escaped}'");
    let mut bytes: Vec<u8> = Vec::with_capacity(escaped.len());
    let mut rest = escaped;
    while !rest.is_empty() {
        if rest.starts_with('%') {
            // An escape is a `%` and two hexadecimal digits. Anything else,
            // a cut-off one included, does not unescape.
            let digits = rest
                .get(1..3)
                .filter(|digits| digits.bytes().all(|digit| digit.is_ascii_hexdigit()));
            let Some(digits) = digits else {
                return Err(failed());
            };
            let byte = u8::from_str_radix(digits, 16).map_err(|_| failed())?;
            bytes.push(byte);
            rest = &rest[3..];
            continue;
        }
        let character = rest.chars().next().ok_or_else(failed)?;
        let mut buffer = [0u8; 4];
        bytes.extend_from_slice(character.encode_utf8(&mut buffer).as_bytes());
        rest = &rest[character.len_utf8()..];
    }
    // What does not read as whole UTF-8 text does not unescape either: half
    // a character, or a surrogate.
    String::from_utf8(bytes).map_err(|_| failed())
}
