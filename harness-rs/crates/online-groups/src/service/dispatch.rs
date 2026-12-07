//! The calls the host makes: one method name and the positional arguments of
//! the IPC call it stands for, answered with what that call returned.
//!
//! The window sends what it sends, so every argument is checked for what it
//! is before it is used. Where the TypeScript handler would have failed on a
//! value of the wrong kind, with whatever words the interpreter chose, this
//! says which argument was wrong.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Map, Value};

use super::Shared;
use crate::error::{code, GroupError, GroupResult};
use crate::messages as msg;
use crate::types::MAX_FILE_BYTES;

/// The positional arguments of a call. One that was not passed reads as
/// `null`, which is how it arrives from a host that forwards IPC calls.
struct Args(Vec<Value>);

impl Args {
    fn at(&self, index: usize) -> &Value {
        self.0.get(index).unwrap_or(&Value::Null)
    }

    /// An argument as it was passed, or `None` for one that was not.
    fn optional(&self, index: usize) -> Option<&Value> {
        match self.0.get(index) {
            None | Some(Value::Null) => None,
            Some(value) => Some(value),
        }
    }

    fn text(&self, index: usize, name: &str) -> GroupResult<String> {
        self.at(index)
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| GroupError::invalid(format!("{name} must be a string.")))
    }

    fn optional_text(&self, index: usize, name: &str) -> GroupResult<Option<String>> {
        self.optional(index)
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| GroupError::invalid(format!("{name} must be a string.")))
            })
            .transpose()
    }

    fn record<'a>(&'a self, index: usize, name: &str) -> GroupResult<&'a Map<String, Value>> {
        self.at(index)
            .as_object()
            .ok_or_else(|| GroupError::invalid(format!("{name} must be an object.")))
    }

    fn list(&self, index: usize, name: &str) -> GroupResult<&[Value]> {
        self.at(index)
            .as_array()
            .map(Vec::as_slice)
            .ok_or_else(|| GroupError::invalid(format!("{name} must be an array.")))
    }
}

impl Shared {
    /// Answers one call from the host. `method` is the IPC channel name with
    /// `:` for `.`; the `onlineGroups.` part may be left off, as the host
    /// passes it either way.
    pub(crate) async fn call(self: &Arc<Self>, method: &str, params: Value) -> GroupResult<Value> {
        let method = method.strip_prefix("onlineGroups.").unwrap_or(method);
        let args = Args(match params {
            Value::Array(items) => items,
            // No arguments at all is an empty call, not a malformed one.
            Value::Null => Vec::new(),
            _ => return Err(GroupError::invalid("params must be an array of arguments.")),
        });
        match method {
            "state" => self.get_state().await,
            "getGroup" => self.group_view(&args.text(0, "groupId")?),
            // The handler passed `identity || {}`: nothing sent changes nothing.
            "saveIdentity" => {
                let input = args.at(0).as_object().cloned().unwrap_or_default();
                self.save_identity(&Value::Object(input)).await
            }
            "refresh" => self.refresh_discovery().await,
            "trustPeer" => {
                let peer_id = args.at(0).as_str().unwrap_or_default();
                self.trust_peer(peer_id).await
            }
            "acknowledgePeer" => {
                let peer_id = args.text(0, "peerId")?;
                self.acknowledge_peer(&peer_id).await
            }
            "create" => {
                let input = args.record(0, "input")?.clone();
                self.create_group(&Value::Object(input)).await
            }
            "update" => {
                let group_id = args.text(0, "groupId")?;
                let input = args.record(1, "input")?.clone();
                self.update_group(&group_id, &Value::Object(input)).await
            }
            "invite" => {
                let group_id = args.text(0, "groupId")?;
                let peer_ids = args.list(1, "peerIds")?.to_vec();
                let role = args.optional_text(2, "role")?;
                self.invite_peers(&group_id, &peer_ids, role.as_deref())
                    .await
            }
            "requestJoin" => {
                let peer_id = args.text(0, "peerId")?;
                let group_id = args.text(1, "groupId")?;
                let role = args.optional_text(2, "role")?;
                self.request_join(&peer_id, &group_id, role.as_deref())
                    .await
            }
            "setMemberAccessRole" => {
                let group_id = args.text(0, "groupId")?;
                let member_peer_id = args.text(1, "memberPeerId")?;
                let admin = args.at(2).as_str() == Some("admin");
                self.set_member_access_role(&group_id, &member_peer_id, admin)
                    .await?;
                self.get_state().await
            }
            "acceptInvitation" => {
                let invitation_id = args.text(0, "invitationId")?;
                let role = args.optional_text(1, "role")?;
                self.accept_invitation(&invitation_id, role.as_deref())
                    .await
            }
            "declineInvitation" => {
                let invitation_id = args.text(0, "invitationId")?;
                self.decline_invitation(&invitation_id).await
            }
            "decideJoinRequest" => {
                let request_id = args.text(0, "requestId")?;
                let approved = crate::text::truthy(args.at(1));
                self.decide_join_request(&request_id, approved).await
            }
            "addAgent" => {
                let group_id = args.text(0, "groupId")?;
                let agent_id = args.text(1, "agentId")?;
                let role = args.optional_text(2, "role")?;
                let description = args.optional_text(3, "description")?;
                // Last, so that a window from before names could be given
                // sends what it always did.
                let name = args.optional_text(4, "name")?;
                let instance_key = args.optional_text(5, "instanceKey")?;
                self.add_agent(
                    &group_id,
                    &agent_id,
                    role.as_deref(),
                    description.as_deref(),
                    name.as_deref(),
                    instance_key.as_deref(),
                )
                .await
            }
            "setViewedGroup" => {
                self.set_viewed_group(args.optional(0).and_then(Value::as_str));
                Ok(Value::Null)
            }
            "removeAgent" => {
                let group_id = args.text(0, "groupId")?;
                let member_id = args.text(1, "memberId")?;
                self.remove_agent(&group_id, &member_id).await
            }
            "getAgentGrants" | "setAgentGrants" => {
                let group_id = args.text(0, "groupId")?;
                let member_id = args.text(1, "memberId")?;
                let peers = if method == "setAgentGrants" {
                    Some(args.list(2, "peerIds")?)
                } else {
                    None
                };
                Ok(json!(self.agent_grants(&group_id, &member_id, peers)?))
            }
            "updateAgent" => {
                let group_id = args.text(0, "groupId")?;
                let member_id = args.text(1, "memberId")?;
                let name = args.text(2, "name")?;
                let description = args.text(3, "description")?;
                self.update_agent(&group_id, &member_id, &name, &description)
                    .await
            }
            "setMessageReaction" => {
                let group_id = args.text(0, "groupId")?;
                let message_id = args.text(1, "messageId")?;
                let emoji = args.text(2, "emoji")?;
                let active = args
                    .optional(3)
                    .and_then(Value::as_bool)
                    .ok_or_else(|| GroupError::invalid("active must be a boolean"))?;
                self.set_message_reaction(&group_id, &message_id, &emoji, active)
                    .await
            }
            "markMessagesRead" => {
                let group_id = args.text(0, "groupId")?;
                let ids = args
                    .optional(1)
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                self.mark_messages_read(&group_id, &ids).await
            }
            "sendMessage" => {
                let group_id = args.text(0, "groupId")?;
                let content = args.text(1, "content")?;
                // The handler's own default: no files unless any are passed.
                let files = match args.optional(2) {
                    None => Vec::new(),
                    Some(Value::Array(files)) => files.clone(),
                    Some(_) => return Err(GroupError::invalid("files must be an array.")),
                };
                self.send_message(&group_id, &content, &files, args.optional(3))
                    .await
            }
            "sync" => {
                let group_id = args.text(0, "groupId")?;
                self.sync_group(&group_id).await
            }
            "decideDelegation" => {
                let group_id = args.text(0, "groupId")?;
                let delegation_id = args.text(1, "delegationId")?;
                let approved = crate::text::truthy(args.at(2));
                self.decide_delegation(&group_id, &delegation_id, approved)
                    .await
            }
            "runAgentMessage" => {
                let group_id = args.text(0, "groupId")?;
                let member_id = args.text(1, "agentMemberId")?;
                let prompt = args.text(2, "prompt")?;
                self.run_owned_agent_message(&group_id, &member_id, &prompt)
                    .await
            }
            "readAttachment" => {
                let group_id = args.text(0, "groupId")?;
                let attachment_id = args.text(1, "attachmentId")?;
                self.read_attachment(&group_id, &attachment_id).await
            }
            "searchMessages" => {
                let group_id = args.text(0, "groupId")?;
                let query = args.optional_text(1, "query")?.unwrap_or_default();
                let limit = args
                    .optional(2)
                    .and_then(Value::as_u64)
                    .map(|limit| limit.min(20) as usize)
                    .unwrap_or(8);
                self.search_messages(&group_id, &query, limit)
            }
            "readFile" => {
                let path = args.at(0);
                let name = args.optional(1);
                let mime_type = args.optional(2);
                read_file(path, name, mime_type).await
            }
            "leave" => {
                let group_id = args.text(0, "groupId")?;
                self.leave_group(&group_id).await
            }
            "delete" => {
                let group_id = args.text(0, "groupId")?;
                self.delete_group(&group_id).await
            }
            // Not an IPC call: what the host's own Agent tool calls to hand a
            // task to an Agent of somebody else's.
            "createDelegation" => {
                let group_id = args.text(0, "groupId")?;
                let target_member_id = args.text(1, "targetMemberId")?;
                let task = args.text(2, "task")?;
                let source_agent_id = args.optional_text(3, "sourceAgentId")?;
                self.create_delegation(
                    &group_id,
                    &target_member_id,
                    &task,
                    source_agent_id.as_deref(),
                )
                .await
            }
            other => Err(GroupError::new(
                code::UNKNOWN_METHOD,
                format!("Unknown online groups method: {other}"),
            )),
        }
    }
}

/// Reads a file of the person's choosing for sending with a message.
///
/// What `path.resolve` did in the handler is kept: the path is made absolute
/// against the working directory of the process and tidied, without looking
/// at the file system. Where that is depends on where the host was started
/// from, which is why what the window sends is an absolute path.
async fn read_file(
    file_path: &Value,
    name: Option<&Value>,
    mime_type: Option<&Value>,
) -> GroupResult<Value> {
    // `String(filePath || '')`: anything but a string is no path at all.
    let requested = file_path.as_str().unwrap_or_default();
    let resolved = resolve(requested)?;
    let metadata = tokio::fs::metadata(&resolved)
        .await
        .map_err(|error| file_error(error, "stat", &resolved))?;
    if !metadata.is_file() {
        return Err(GroupError::invalid(msg::FILE_IS_NOT_A_FILE));
    }
    if metadata.len() > MAX_FILE_BYTES as u64 {
        return Err(GroupError::invalid(msg::FILE_EXCEEDS_LIMIT));
    }
    let data = tokio::fs::read(&resolved)
        .await
        .map_err(|error| file_error(error, "open", &resolved))?;
    // `String(name || path.basename(resolved))`: whatever is passed is taken,
    // and an empty one means the file names itself.
    let name = match name {
        Some(value @ Value::String(_)) if !crate::text::truthy(value) => file_name(&resolved),
        Some(value) if crate::text::truthy(value) => super::transport::js_string(value),
        _ => file_name(&resolved),
    };
    let mime_type = match mime_type {
        Some(Value::String(text)) if text.contains('/') => text.clone(),
        _ => crate::types::defaults::MIME_TYPE.to_string(),
    };
    Ok(json!({
        "name": name,
        "mimeType": mime_type,
        "size": data.len(),
        "dataBase64": crate::text::encode_base64(&data),
    }))
}

/// `path.resolve(path)`: absolute, with `.` taken out and `..` folded in.
fn resolve(path: &str) -> GroupResult<PathBuf> {
    let current =
        std::env::current_dir().map_err(|error| file_error(error, "stat", Path::new(".")))?;
    let joined = if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        current.join(path)
    };
    let mut tidy = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            // `..` above the root is the root, where `pop` leaves it.
            Component::ParentDir => {
                let _ = tidy.pop();
            }
            other => tidy.push(other.as_os_str()),
        }
    }
    Ok(tidy)
}

/// The file's own name, as `path.basename` gave it.
fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// A file that would not read, in the words Node put on it, so that what the
/// window says of a missing file did not change with the move into Rust.
fn file_error(error: std::io::Error, syscall: &str, path: &Path) -> GroupError {
    use std::io::ErrorKind;
    let (code, text) = match error.kind() {
        ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        _ => ("EIO", "i/o error"),
    };
    GroupError::new(
        code::IO,
        format!("{code}: {text}, {syscall} '{}'", path.display()),
    )
}
