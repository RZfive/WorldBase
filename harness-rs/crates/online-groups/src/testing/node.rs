//! One instance in a test: its groups, its channel and its host.
//!
//! The calls go in the way the host would make them, through
//! [`OnlineGroups::dispatch`], and what comes out is compared as the window
//! would read it. Files are read straight off the disk where it matters what
//! was written, not only what the service says it wrote.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use worldbase_lan::bridge::HostBridge;
use worldbase_lan::channel::{LanError, LanIdentity, PeerChannel, PeerRequest, PeerResponse};

use super::channel::MemoryChannel;
use super::host::RecordingHost;
use super::Network;
use crate::error::GroupError;
use crate::types::{GroupRecord, InboxItem};
use crate::{OnlineGroups, OpenOptions};

impl Network {
    /// An instance going by that name, with nothing in its files.
    pub(crate) fn node(self: &Arc<Self>, name: &str) -> Node {
        self.node_with(name, Arc::new(RecordingHost::default()))
    }

    /// The same, with a host the test has set up beforehand.
    pub(crate) fn node_with(self: &Arc<Self>, name: &str, host: Arc<RecordingHost>) -> Node {
        let dir = self.root().join(name);
        self.node_as(name, dir, host)
    }

    /// An instance whose files the test writes first: one that has been in
    /// use for a while, or one written by the version before this one.
    pub(crate) fn node_with_files(
        self: &Arc<Self>,
        name: &str,
        host: Arc<RecordingHost>,
        write: impl FnOnce(&Path),
    ) -> Node {
        let dir = self.root().join(name);
        std::fs::create_dir_all(&dir).expect("the instance's directory can be made");
        write(&dir);
        self.node_as(name, dir, host)
    }

    /// An instance over the files in `dir`, new or not.
    pub(crate) fn node_as(
        self: &Arc<Self>,
        name: &str,
        dir: PathBuf,
        host: Arc<RecordingHost>,
    ) -> Node {
        let service = OnlineGroups::open(OpenOptions {
            data_dir: dir.clone(),
            host: Arc::clone(&host) as Arc<dyn HostBridge>,
        })
        .expect("the online groups open");
        let made = self.next_address();
        let channel = MemoryChannel::new(
            Arc::clone(self),
            name,
            identity_for(name, made, service.instance_id(), 0),
            Some(service.clone()),
        );
        service.attach_channel(Arc::clone(&channel) as Arc<dyn PeerChannel>);
        self.register(name, Arc::clone(&channel));
        Node {
            name: name.to_string(),
            service,
            channel,
            host,
            dir,
            made,
        }
    }
}

/// An identity for the channel of an instance: a certificate that says its
/// name and how many times it was made anew.
fn identity_for(name: &str, made: u16, instance_id: &str, anew: u32) -> LanIdentity {
    let certificate = match anew {
        0 => format!("-----BEGIN CERTIFICATE-----\n{name}\n-----END CERTIFICATE-----\n"),
        other => format!(
            "-----BEGIN CERTIFICATE-----\n{name}, made anew {other} times\n-----END CERTIFICATE-----\n"
        ),
    };
    let fingerprint = crate::text::sha256_hex(certificate.as_bytes());
    LanIdentity {
        instance_id: instance_id.to_string(),
        certificate,
        fingerprint,
        // An address nobody listens on: a number for each instance, for where
        // a group would say its members can be reached.
        base_url: format!("https://192.168.50.{}:{}", 10 + made % 200, 19_600 + made),
    }
}

/// One instance in a test.
pub(crate) struct Node {
    pub name: String,
    pub service: OnlineGroups,
    pub channel: Arc<MemoryChannel>,
    pub host: Arc<RecordingHost>,
    /// Where its files are.
    pub dir: PathBuf,
    made: u16,
}

impl Node {
    /// The id this instance goes by on the network.
    pub(crate) fn id(&self) -> String {
        self.service.instance_id().to_string()
    }

    /// Where the channel says this instance can be reached.
    pub(crate) fn url(&self) -> String {
        self.channel.identity().base_url.clone()
    }

    /// The same instance with a new certificate: what happens when the files
    /// are kept but the certificate is made again. The id is unchanged.
    pub(crate) fn recertificate(&mut self, network: &Arc<Network>) {
        let again = 1 + self
            .channel
            .identity()
            .certificate
            .matches("made anew")
            .count() as u32;
        let channel = MemoryChannel::new(
            Arc::clone(network),
            &self.name,
            identity_for(&self.name, self.made, self.service.instance_id(), again),
            Some(self.service.clone()),
        );
        // What the old one knew of the others is kept, as it would be if
        // only the certificate had changed: who it saw, and its record of
        // them.
        let seen = self.channel.seen();
        for name in &seen {
            channel.see_one(name);
        }
        for (instance_id, mark) in self.channel.records() {
            channel.mark(&instance_id, mark);
        }
        self.service
            .attach_channel(Arc::clone(&channel) as Arc<dyn PeerChannel>);
        network.register(&self.name, Arc::clone(&channel));
        self.channel = channel;
    }

    /// Makes a call the way the host does, and returns what it was answered.
    pub(crate) async fn ask(&self, method: &str, args: Value) -> Result<Value, GroupError> {
        self.service
            .dispatch(&format!("onlineGroups.{method}"), args)
            .await
    }

    /// The same, sure that it is answered: a refusal fails the test, saying
    /// which call and with what words.
    pub(crate) async fn call(&self, method: &str, args: Value) -> Value {
        match self.ask(method, args).await {
            Ok(value) => value,
            Err(error) => panic!(
                "{}: onlineGroups.{method} was refused: {} ({})",
                self.name, error.message, error.code
            ),
        }
    }

    /// Makes a call that has to be refused, with exactly these words. Returns
    /// the code the refusal went by.
    pub(crate) async fn refused(&self, method: &str, args: Value, message: &str) -> String {
        self.refused_like(method, args, message)
            .await
            .expect("the refusal did not match")
    }

    /// The same, with a regular expression instead of the whole message.
    pub(crate) async fn refused_like(
        &self,
        method: &str,
        args: Value,
        pattern: &str,
    ) -> Option<String> {
        let regex = regex::Regex::new(pattern).expect("the pattern is valid");
        match self.ask(method, args).await {
            Err(error) => {
                assert!(
                    regex.is_match(&error.message),
                    "{}: onlineGroups.{method} was refused with {:?}, which does not match {pattern:?}",
                    self.name,
                    error.message
                );
                Some(error.code)
            }
            Ok(value) => panic!(
                "{}: onlineGroups.{method} was answered, with {value}",
                self.name
            ),
        }
    }

    /// The whole state, as `onlineGroups.state` gives it.
    pub(crate) async fn state(&self) -> Value {
        self.call("state", Value::Array(Vec::new())).await
    }

    /// A group as it is on the disk, without the role read off the row.
    pub(crate) fn group(&self, group_id: &str) -> Option<GroupRecord> {
        self.service.shared.stored_group(group_id)
    }

    /// A group as it has to be there.
    #[track_caller]
    pub(crate) fn the_group(&self, group_id: &str) -> GroupRecord {
        self.group(group_id)
            .unwrap_or_else(|| panic!("{} has no group {group_id}", self.name))
    }

    /// Every group of this instance, as they are on the disk.
    pub(crate) fn groups(&self) -> Vec<GroupRecord> {
        self.service.shared.list_groups()
    }

    /// The inbox as it is on the disk.
    pub(crate) fn inbox(&self) -> Vec<InboxItem> {
        self.service.shared.inbox()
    }

    /// The inbox entries that are still waiting for an answer.
    pub(crate) fn pending(&self) -> Vec<InboxItem> {
        self.inbox()
            .into_iter()
            .filter(|item| item.status == crate::types::InboxStatus::Pending)
            .collect()
    }

    /// A file of this instance as it was written, before anything is made of
    /// it.
    pub(crate) fn record(&self, name: &str) -> Value {
        read_json(&self.dir.join(name))
    }

    /// The people in the group, agents left out.
    pub(crate) fn humans_in(&self, group_id: &str) -> Vec<String> {
        self.the_group(group_id)
            .members
            .iter()
            .filter(|member| member.kind == crate::types::MemberKind::Human)
            .map(|member| member.peer_id.clone())
            .collect()
    }

    /// Sees the instances named announcing themselves.
    pub(crate) fn see(&self, who: &[&Node]) {
        let names = who
            .iter()
            .map(|other| other.name.as_str())
            .collect::<Vec<_>>();
        self.channel.see(&names);
    }

    /// Lets what was started in the background finish: follows one change
    /// after another until nothing more comes.
    pub(crate) async fn settle(&self) {
        // Longer than the window in which changes are gathered, and than any
        // wait the service makes for an answer it expects right away.
        tokio::time::sleep(Duration::from_millis(400)).await;
    }

    /// Waits until `done` holds, failing the test if it does not within a
    /// while. What is waited for happens on other tasks, so this yields.
    pub(crate) async fn wait_for(&self, what: &str, mut done: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        while !done() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{}: timed out waiting for {what}",
                self.name
            );
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    /// How long the background means to wait before it reads the groups
    /// again.
    pub(crate) fn reading_wait(&self) -> Duration {
        self.service.shared.with_state(|state| state.pace.interval)
    }

    /// Makes this instance out to have been suspended for `away`: that much
    /// more of the wall clock has passed since it last read the groups, and
    /// none of its readings ran in it. For a test with the time paused, where
    /// the wall clock itself runs on and cannot be moved.
    pub(crate) fn suspended_for(&self, away: Duration) {
        self.service
            .shared
            .with_state(|state| state.suspended_for(away));
    }

    /// Sends a request to another instance as this one, and returns what came
    /// of it at the channel, if the channel carried it at all.
    pub(crate) async fn try_request(
        &self,
        to: &Node,
        request: PeerRequest,
    ) -> Result<PeerResponse, LanError> {
        self.channel
            .send(PeerRequest {
                peer_id: to.id(),
                base_url: to.url(),
                ..request
            })
            .await
    }

    /// The same, sure that it was answered: returns the status and the body.
    pub(crate) async fn request(&self, to: &Node, request: PeerRequest) -> (u16, Value) {
        match self.try_request(to, request).await {
            Ok(response) => (response.status, response.body),
            Err(error) => panic!(
                "{}: the request to {} did not arrive: {error}",
                self.name, to.name
            ),
        }
    }

    /// The same, with the request handed over exactly as it is written: the
    /// sender is whoever the request says it is, or nobody. The real channel
    /// never lets that happen, so this is only for proving that a handler
    /// does not take a request's word for who sent it.
    pub(crate) async fn request_as_written(
        &self,
        to: &Node,
        mut request: PeerRequest,
    ) -> PeerResponse {
        request.base_url = to.url();
        let answer = to
            .channel
            .answer_as_written(request.clone())
            .await
            .expect("the instance answers requests");
        if let Some(network) = self.channel.network() {
            network.note(&request, &Ok(answer.clone()));
        }
        answer
    }

    /// The group file as JSON, to compare field by field.
    pub(crate) fn group_file(&self, group_id: &str) -> Value {
        self.record(&format!("groups/{group_id}.json"))
    }
}

/// A file as it was written.
pub(crate) fn read_json(path: &Path) -> Value {
    let text = std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("{} could not be read: {error}", path.display()));
    serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("{} is not JSON: {error}", path.display()))
}

/// Writes a file as the test wants it, in the form the store writes.
pub(crate) fn write_json(path: &Path, value: &Value) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("the directory can be made");
    }
    std::fs::write(
        path,
        serde_json::to_string_pretty(value).expect("the value is written"),
    )
    .expect("the file is written");
}
