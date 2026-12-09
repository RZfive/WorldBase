//! The host, as far as the groups can tell: it writes down what it is asked,
//! and answers what the test said it would.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, PoisonError};

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::Notify;
use worldbase_lan::bridge::{event, request, HostBridge};

/// What the host answers when asked to run an Agent.
#[derive(Debug, Clone)]
pub(crate) enum Reply {
    /// The Agent said this.
    Text(String),
    /// The Agent said this with files for its group reply.
    TextWithAttachments {
        text: String,
        attachments: Vec<Value>,
    },
    /// The Agent was run and something went wrong, in the host's own words.
    Error(String),
    /// The Agent ran and said nothing.
    Silent,
    /// No answer came back at all: the host is not there, or took too long.
    Unanswered,
    /// The run is still going: nothing comes back while the test waits.
    Hangs,
    /// The run waits for the test to release it, then says this.
    Held { release: Arc<Notify>, text: String },
}

/// The card of a built-in Agent of this machine, as the suite's `agent` made
/// it: with no `providerId`. A command-line platform is known by that field,
/// so a card without it is not one.
pub(crate) fn agent_card(id: &str, name: &str) -> Value {
    json!({
        "id": id,
        "name": name,
        "icon": "🤖",
        "description": format!("{name} description"),
        "systemPrompt": "Help the group.",
        "skillIds": [],
        "memoryScopes": [],
    })
}

/// What a run asked of the host answered, or what it waits for first.
enum Answer {
    Ready(Result<Value, String>),
    Hangs,
    Held { release: Arc<Notify>, text: String },
}

#[derive(Default)]
struct Within {
    /// Every request, with what it carried, in order.
    asked: Vec<(String, Value)>,
    /// Every notification, with what it carried, in order.
    notes: Vec<(String, Value)>,
    /// The Agents the host knows, by the order they were given.
    agents: Vec<Value>,
    /// Why the host cannot say which Agents it has, when it cannot.
    registry_down: Option<String>,
    /// What the next runs answer, in order. After these run out, the Agent
    /// runs and says nothing.
    runs: VecDeque<Reply>,
}

/// A host that keeps a record.
pub(crate) struct RecordingHost {
    within: Mutex<Within>,
}

impl Default for RecordingHost {
    fn default() -> Self {
        Self {
            within: Mutex::new(Within::default()),
        }
    }
}

impl RecordingHost {
    /// A host that knows these Agents, each by id and name.
    pub(crate) fn with_agents(agents: &[(&str, &str)]) -> Self {
        let host = Self::default();
        for (id, name) in agents {
            host.agent(id, name);
        }
        host
    }

    /// A host that knows these Agents, each by the whole card the host keeps
    /// of it.
    pub(crate) fn with_cards(cards: &[Value]) -> Self {
        let host = Self::default();
        host.within(|within| within.agents.extend(cards.iter().cloned()));
        host
    }

    fn within<T>(&self, read: impl FnOnce(&mut Within) -> T) -> T {
        let mut within = self.within.lock().unwrap_or_else(PoisonError::into_inner);
        read(&mut within)
    }

    /// An Agent this machine has.
    pub(crate) fn agent(&self, id: &str, name: &str) -> &Self {
        let card = agent_card(id, name);
        self.within(|within| within.agents.push(card));
        self
    }

    /// The host cannot say which Agents it has, and answers this instead.
    pub(crate) fn registry_down(&self, reason: &str) {
        self.within(|within| within.registry_down = Some(reason.to_string()));
    }

    /// What the next runs of an Agent answer, in order.
    pub(crate) fn answers(&self, replies: Vec<Reply>) {
        self.within(|within| within.runs.extend(replies));
    }

    /// The payloads of every request of that kind, in order.
    pub(crate) fn asked(&self, kind: &str) -> Vec<Value> {
        self.within(|within| {
            within
                .asked
                .iter()
                .filter(|(asked, _)| asked == kind)
                .map(|(_, payload)| payload.clone())
                .collect()
        })
    }

    /// Every request made of the host, in order: the kind and the payload.
    pub(crate) fn requests(&self) -> Vec<(String, Value)> {
        self.within(|within| within.asked.clone())
    }

    /// Every notification, in order: the event and the payload.
    pub(crate) fn notes(&self) -> Vec<(String, Value)> {
        self.within(|within| within.notes.clone())
    }

    /// What came with each `GROUPS_CHANGED` notification, in order.
    pub(crate) fn changes(&self) -> Vec<Value> {
        self.notes()
            .into_iter()
            .filter(|(event, _)| event == event::GROUPS_CHANGED)
            .map(|(_, payload)| payload)
            .collect()
    }

    /// The `GROUPS_CHANGED` notifications with that action.
    pub(crate) fn changed(&self, action: &str) -> Vec<Value> {
        self.changes()
            .into_iter()
            .filter(|payload| payload.get("action").and_then(Value::as_str) == Some(action))
            .collect()
    }
}

#[async_trait]
impl HostBridge for RecordingHost {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        let answer = self.within(|within| -> Answer {
            within.asked.push((kind.to_string(), payload.clone()));
            if kind == request::RESOLVE_AGENT {
                return Answer::Ready(match &within.registry_down {
                    Some(reason) => Ok(json!({ "error": reason })),
                    None => {
                        let wanted = payload.get("agentId").and_then(Value::as_str);
                        let agent = within
                            .agents
                            .iter()
                            .find(|agent| agent.get("id").and_then(Value::as_str) == wanted)
                            .cloned();
                        Ok(json!({ "agent": agent }))
                    }
                });
            }
            if kind == request::RUN_AGENT {
                return match within.runs.pop_front() {
                    Some(Reply::Text(text)) => Answer::Ready(Ok(json!({ "text": text }))),
                    Some(Reply::TextWithAttachments { text, attachments }) => {
                        Answer::Ready(Ok(json!({ "text": text, "attachments": attachments })))
                    }
                    Some(Reply::Error(error)) => Answer::Ready(Ok(json!({ "error": error }))),
                    Some(Reply::Silent) | None => Answer::Ready(Ok(json!({}))),
                    Some(Reply::Unanswered) => {
                        Answer::Ready(Err(format!("no host to answer {kind}")))
                    }
                    // Said by waiting, outside the lock.
                    Some(Reply::Hangs) => Answer::Hangs,
                    Some(Reply::Held { release, text }) => Answer::Held { release, text },
                };
            }
            Answer::Ready(Err(format!("no host to answer {kind}")))
        });
        match answer {
            Answer::Ready(answer) => answer,
            // The run is still going.
            Answer::Hangs => std::future::pending().await,
            Answer::Held { release, text } => {
                release.notified().await;
                Ok(json!({ "text": text }))
            }
        }
    }

    async fn notify(&self, event: &str, payload: Value) {
        self.within(|within| within.notes.push((event.to_string(), payload)));
    }
}
