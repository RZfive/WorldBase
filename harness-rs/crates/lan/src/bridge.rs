//! What the LAN crates may ask of the host that runs the harness.
//!
//! The harness owns every socket on the local network: discovery, the channel
//! between instances and the LAN API. What it does not own is the host, which
//! on the desktop is Electron: only the host can run a local agent, open a
//! file of the person's choosing, or put something on screen. The crates that
//! need any of that ask through this trait; `core` is what connects it to the
//! host channel (`host.request` / `host.respond`).

use async_trait::async_trait;
use serde_json::Value;

/// Kinds of request the online-group service makes of the host.
pub mod request {
    /// Run one of this instance's agents for a group and return what it said.
    ///
    /// In: `{ agentId, task, context, groupName, groupId }`, what the agent is
    /// asked and for which group. Out: `{ text }`, or `{ error }` when the
    /// agent could not be run or said nothing.
    pub const RUN_AGENT: &str = "onlineGroups.runAgent";

    /// Which Agent of this machine an id is, for showing it in a group.
    ///
    /// In: `{ agentId }`. Out: `{ agent: { id, name, icon?, description?,
    /// providerId? } }`, `{ agent: null }` when this machine has no such
    /// Agent, or `{ error }` when the host could not say. Nothing is run:
    /// this is answered in seconds.
    pub const RESOLVE_AGENT: &str = "onlineGroups.resolveAgent";
}

/// Events the LAN crates tell the host about. Nobody answers these.
pub mod event {
    /// Something in the online groups changed and the window should be told.
    /// Payload: `{ action, groupId? }`, with the same actions as before the
    /// move into Rust.
    pub const GROUPS_CHANGED: &str = "onlineGroups.changed";
    pub const GROUP_MENTION_RECEIVED: &str = "onlineGroups.mentionReceived";
}

/// How long a host may take over a request that runs an agent. Agents are
/// slow, and a group agent that is cut off mid-run loses its reply.
///
/// Whoever connects a [`HostBridge`] to a host has to let
/// [`request::RUN_AGENT`] take at least this long. Otherwise the host gives
/// up first, and the reply of an agent that was still working is lost.
/// [`request::RESOLVE_AGENT`] is the other way round: it is answered in
/// seconds, and a host that has not by then is given up on.
pub const AGENT_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(21 * 60);

#[async_trait]
pub trait HostBridge: Send + Sync {
    /// A request the host has to answer.
    ///
    /// `Err` means no answer came, because there is no host or it took too
    /// long. A host that ran into trouble answers `Ok` with its own error
    /// field: that is the host's business to phrase.
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String>;

    /// Told to the host, with no answer expected.
    async fn notify(&self, event: &str, payload: Value);
}

/// A host that is not there: every request fails and every notification is
/// dropped. What the harness has when it is run from the CLI, and what tests
/// use that do not care what the host would have said.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoHost;

#[async_trait]
impl HostBridge for NoHost {
    async fn request(&self, kind: &str, _payload: Value) -> Result<Value, String> {
        Err(format!("no host to answer {kind}"))
    }

    async fn notify(&self, _event: &str, _payload: Value) {}
}

/// The rest of this harness, as the LAN crates reach it.
///
/// A crate that serves the network cannot also be the one that runs a
/// project or talks to a provider: those live in `core`, which depends on
/// the LAN crates and not the other way round. So they are reached the way a
/// host would reach them, by method name, and `core` answers in-process.
/// What a method takes and returns is what it takes and returns over the
/// host channel.
#[async_trait]
pub trait HarnessBridge: Send + Sync {
    async fn call(&self, method: &str, params: Value) -> Result<Value, String>;
}
