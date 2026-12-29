//! One-shot decisions for native scheduler runs that have no chat session.
//! Only a desktop with an approval UI opts in. No decision is persisted.
use crate::hub::Hub;
use serde_json::json;
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const WAIT: Duration = Duration::from_secs(300);

pub(crate) struct ScheduledApproval {
    hub: Weak<Hub>,
    schedule_id: String,
    name: String,
    conversation_id: String,
    denied: Mutex<HashSet<u64>>,
}

impl ScheduledApproval {
    pub(crate) fn new(hub: &Arc<Hub>, id: &str, name: &str, conversation_id: &str) -> Arc<Self> {
        Arc::new(Self {
            hub: Arc::downgrade(hub),
            schedule_id: id.into(),
            name: name.into(),
            conversation_id: conversation_id.into(),
            denied: Mutex::default(),
        })
    }

    pub(super) async fn ask(
        &self,
        request_id: &str,
        tool: &str,
        summary: &str,
        abort: Option<&CancellationToken>,
    ) -> bool {
        let Some(hub) = self.hub.upgrade() else {
            return false;
        };
        // Declining one operation must not disable other uses of that tool.
        // Keep only an in-memory duplicate key, never the displayed arguments.
        let mut key = DefaultHasher::new();
        (tool, summary).hash(&mut key);
        let key = key.finish();
        if self.denied.lock().unwrap().contains(&key)
            || abort.is_some_and(CancellationToken::is_cancelled)
        {
            return false;
        }
        let stream = format!("worldbase-scheduler-{}", self.schedule_id);
        let mut close = CloseOnDrop(Some((
            Arc::downgrade(&hub),
            stream.clone(),
            json!({
                "scheduleId": self.schedule_id, "conversationId": self.conversation_id,
                "permissionId": request_id,
            }),
        )));
        let request = hub.host_request(&stream, "scheduler.permission", json!({
            "scheduleId": self.schedule_id, "taskName": self.name, "conversationId": self.conversation_id,
            "permissionId": request_id, "toolName": tool, "argsSummary": summary,
            "deadlineMs": WAIT.as_millis() as u64,
        }), WAIT);
        let result = match abort {
            Some(token) => tokio::select! {
                biased;
                _ = token.cancelled() => return false,
                reply = request => reply,
            },
            None => request.await,
        };
        if result.is_ok() {
            close.0 = None;
        }
        let approved =
            result.is_ok_and(|value| value["approved"] == true && value["error"].is_null());
        if !approved {
            // A retry loop must not keep reopening a dismissed/expired card.
            self.denied.lock().unwrap().insert(key);
        }
        approved
    }
}

// Cancellation can drop the entire scheduler future, including a pending
// host_request. Retire the exact card without waiting for renderer activity.
struct CloseOnDrop(Option<(Weak<Hub>, String, serde_json::Value)>);

impl Drop for CloseOnDrop {
    fn drop(&mut self) {
        let Some((owner, stream, payload)) = self.0.take() else {
            return;
        };
        if let (Some(hub), Ok(runtime)) = (owner.upgrade(), tokio::runtime::Handle::try_current()) {
            runtime.spawn(async move {
                let _ = hub
                    .host_request(
                        &stream,
                        "scheduler.permissionClosed",
                        payload,
                        Duration::from_secs(3),
                    )
                    .await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::{check_for_execution, ExecutionScope};
    use worldbase_protocol::{event::EventKind, types::CapabilityRisk};

    fn fixture() -> (tempfile::TempDir, Arc<Hub>) {
        let tmp = tempfile::tempdir().unwrap();
        let store =
            Arc::new(worldbase_memory::Store::open(&tmp.path().join("app.sqlite")).unwrap());
        let hub =
            Hub::new_with_plugins_root(tmp.path().to_owned(), store, tmp.path().join("plugins"))
                .unwrap();
        (tmp, hub)
    }

    #[tokio::test]
    async fn desktop_tasks_ask_for_one_action_across_tool_families() {
        let (_tmp, hub) = fixture();
        let task = ScheduledApproval::new(&hub, "one", "Check", "conv1");
        let mut events = hub.event_tx.subscribe();
        for (name, auto, risk, answer) in [
            ("future_tool", false, None, true),
            ("future_tool", false, None, false),
            ("mcp__fixture__analyze", true, None, true),
            (
                "change_record",
                true,
                Some(CapabilityRisk::ExternalEffect),
                false,
            ),
            (
                "change_state",
                false,
                Some(CapabilityRisk::WriteReversible),
                true,
            ),
        ] {
            let args = json!({"item":"synthetic"});
            let mut scope = ExecutionScope {
                scheduled: Some(task.clone()),
                ..Default::default()
            };
            let check = check_for_execution(
                &hub,
                "run",
                "ask",
                name,
                &args,
                None,
                false,
                auto,
                None,
                risk,
                Some(&mut scope),
            );
            let decision = async {
                loop {
                    let event = events.recv().await.unwrap();
                    if let EventKind::HostRequest {
                        request_id,
                        request_kind,
                        payload,
                    } = event.kind
                    {
                        assert_eq!(event.stream_id, "worldbase-scheduler-one");
                        assert_eq!(request_kind, "scheduler.permission");
                        assert_eq!(payload["toolName"], name);
                        assert_eq!(payload["conversationId"], "conv1");
                        assert_eq!(payload["deadlineMs"], 300_000);
                        assert!(hub.host_respond(&request_id, json!({"approved":answer})));
                        assert!(!hub.host_respond(&request_id, json!({"approved":true})));
                        break;
                    }
                }
            };
            let (allowed, ()) = tokio::time::timeout(Duration::from_secs(4), async {
                tokio::join!(check, decision)
            })
            .await
            .unwrap();
            assert_eq!(allowed, answer);
        }
        let mut scope = ExecutionScope {
            scheduled: Some(task.clone()),
            ..Default::default()
        };
        for (name, policy, auto, expected) in [
            ("future_tool", "ask", false, false),
            ("never", "deny", true, false),
            ("normal", "ask", true, true),
        ] {
            let args = json!({"item":"synthetic"});
            let check = check_for_execution(
                &hub,
                "run",
                policy,
                name,
                &args,
                None,
                false,
                auto,
                None,
                None,
                Some(&mut scope),
            );
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(2), check)
                    .await
                    .unwrap(),
                expected
            );
        }
        assert!(hub.pending_host_requests.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn expired_or_cancelled_tasks_withdraw_and_ignore_late_permission_answers() {
        let (_tmp, hub) = fixture();
        let mut events = hub.event_tx.subscribe();
        for cancel in [false, true] {
            let task = ScheduledApproval::new(&hub, "one", "Check", "conv1");
            let abort = CancellationToken::new();
            let ask = task.ask("id", "future_tool", "display", Some(&abort));
            tokio::pin!(ask);
            assert!(futures::poll!(&mut ask).is_pending());
            let EventKind::HostRequest { request_id, .. } = events.recv().await.unwrap().kind
            else {
                panic!()
            };
            if cancel {
                abort.cancel()
            } else {
                tokio::time::advance(WAIT).await;
            }
            assert!(!ask.await);
            assert!(!hub.host_respond(&request_id, json!({"approved":true})));
            let EventKind::HostRequest {
                request_id,
                request_kind,
                payload,
            } = events.recv().await.unwrap().kind
            else {
                panic!()
            };
            assert_eq!(request_kind, "scheduler.permissionClosed");
            assert_eq!(payload["permissionId"], "id");
            hub.host_respond(&request_id, json!({}));
        }
    }
}
