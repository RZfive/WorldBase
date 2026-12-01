//! Instances of the online groups over the real channel, for the tests.
//!
//! Each instance made here has a channel of its own: a certificate it made
//! for itself, a listener on the loopback at a port nobody else has, and TLS
//! on every request that leaves it or reaches it. So who a request is from is
//! what a handshake proved, and which certificate an instance is known by is
//! what the channel recorded at one. None of it is a test's word.
//!
//! Nothing is discovered. Discovery is never started here, so no multicast
//! goes out and no port is taken for it: each instance's announcement is put
//! into the discovery of the others by hand, and put there again twice a
//! second, because a discovery forgets an instance twelve seconds after it
//! last announced itself.
//!
//! An instance announces where it can be reached in a test, which is the
//! loopback. What the channel says of where this machine may be reached is
//! not touched: every group row and every request still carries that address,
//! as they would on a network, and in a test nothing answers at it. So every
//! request goes where the announcement says and nowhere else.

use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use worldbase_lan::bridge::HostBridge;
use worldbase_lan::channel::pins::PINS_FILE;
use worldbase_lan::channel::{
    Channel, LanError, PeerChannel, PeerRequest, PeerResponse, StartOptions,
};
use worldbase_lan::{DiscoveredPeer, DiscoveryService};

use super::host::RecordingHost;
use super::node::read_json;
use super::{DataDir, Watchdog};
use crate::error::GroupError;
use crate::service::discovery::PeerProfile;
use crate::types::{GroupRecord, InboxItem, InboxStatus};
use crate::{OnlineGroups, OpenOptions};

/// How often what each instance says of itself is put into the others'
/// discovery. Far shorter than the twelve seconds a discovery keeps an
/// instance it has heard from, so that none of them goes stale in a test.
const ANNOUNCED_EVERY: Duration = Duration::from_millis(500);

/// How long anything waited for here may take before the test has failed.
/// What is waited for comes over the channel, in milliseconds on the
/// loopback, and never needs a tenth of this.
pub(crate) const WAIT_AS_LONG_AS: Duration = Duration::from_secs(30);

/// How often what is waited for is looked for again.
const LOOKED_EVERY: Duration = Duration::from_millis(5);

fn lock<T>(held: &Mutex<T>) -> MutexGuard<'_, T> {
    held.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Where an instance is told to be in a test: the loopback, and the port its
/// channel listens on.
fn origin_of(port: u16) -> String {
    format!("https://127.0.0.1:{port}")
}

/// What is running for one instance.
#[derive(Clone)]
struct Running {
    service: OnlineGroups,
    channel: Arc<Channel>,
    discovery: Arc<DiscoveryService>,
    host: Arc<RecordingHost>,
    /// Where its files are: its groups, its certificate, and its record of
    /// the certificates of the others.
    dir: PathBuf,
}

/// What an instance says of itself.
enum Saying {
    /// What it is at the moment, read off it again at every announcing.
    AsItIs,
    /// Its last announcement, said on after it stopped: an announcement
    /// outlives the instance that made it for as long as a discovery keeps it.
    /// Kept apart from the enum, which would otherwise be as large as it for
    /// the sake of the two variants that carry nothing.
    Frozen(Box<DiscoveredPeer>),
    /// Nothing.
    Nothing,
}

/// An instance as the announcing sees it: what runs for it, and what it says.
struct Voice {
    name: String,
    running: Mutex<Running>,
    saying: Mutex<Saying>,
}

impl Voice {
    fn running(&self) -> Running {
        lock(&self.running).clone()
    }

    /// What the instance is announcing, as it would go out: everything it says
    /// of itself, but where it can be reached in a test.
    fn announcement(&self) -> DiscoveredPeer {
        let running = self.running();
        let identity = running.service.discovery_identity();
        DiscoveredPeer {
            instance_id: identity.instance_id,
            display_name: identity.display_name,
            role: identity.role,
            avatar: identity.avatar,
            background: identity.background,
            tags: identity.tags,
            base_url: origin_of(running.channel.status().port),
            app_version: identity.app_version,
            hostname: identity.hostname,
            capabilities: identity.capabilities,
            certificate: identity.certificate,
            groups: identity.groups,
            address: "127.0.0.1".to_string(),
            last_seen_at: crate::text::now_iso(),
            online: true,
            link: None,
        }
    }

    /// What is put into the others' discovery this time, stamped `at`.
    fn says(&self, at: &str) -> Option<DiscoveredPeer> {
        match &*lock(&self.saying) {
            Saying::Nothing => None,
            Saying::AsItIs => Some(DiscoveredPeer {
                last_seen_at: at.to_string(),
                ..self.announcement()
            }),
            Saying::Frozen(frozen) => Some(DiscoveredPeer {
                last_seen_at: at.to_string(),
                ..frozen.as_ref().clone()
            }),
        }
    }
}

/// An announcement that nobody made, for one instance to hear.
struct Lie {
    peer: DiscoveredPeer,
    /// The name the test gave the only instance that hears it.
    heard_by: String,
}

/// What is put about: every instance, what each says, and what has been made
/// up. Held by the announcing and by every instance, so that an instance
/// started again is found where it was.
#[derive(Default)]
struct Air {
    /// In the order they were made.
    voices: Mutex<Vec<Arc<Voice>>>,
    lies: Mutex<Vec<Lie>>,
    /// Channels that are nobody's groups, such as an impostor's.
    others: Mutex<Vec<Arc<Channel>>>,
    /// Held for a whole round of announcing, and by whoever adds to what has
    /// been made up or takes away from it: a round that began before a lie
    /// was made must not put the truth over it afterwards.
    round: Mutex<()>,
}

impl Air {
    /// One round of announcing, with `make_up` done first to what has been
    /// made up.
    ///
    /// What is made up is put in over what was said truly, and kept over it:
    /// an instance that is being told a lie about another hears the lie and
    /// not the truth, for as long as the lie stands. So what an instance sees
    /// does not depend on which of the two was put in last.
    fn announce(&self, make_up: impl FnOnce(&mut Vec<Lie>)) {
        let _one_round = lock(&self.round);
        let voices = lock(&self.voices).clone();
        let mut lies = lock(&self.lies);
        make_up(&mut lies);
        // One moment for all of them, so that the list reads the same from
        // one round to the next.
        let at = crate::text::now_iso();
        for (from, voice) in voices.iter().enumerate() {
            let Some(said) = voice.says(&at) else {
                continue;
            };
            for (to, other) in voices.iter().enumerate() {
                if from == to {
                    continue;
                }
                let lied_to = lies.iter().any(|lie| {
                    lie.heard_by == other.name && lie.peer.instance_id == said.instance_id
                });
                if !lied_to {
                    lock(&other.running).discovery.inject_peer(said.clone());
                }
            }
        }
        for lie in lies.iter() {
            if let Some(heard_by) = voices.iter().find(|voice| voice.name == lie.heard_by) {
                lock(&heard_by.running)
                    .discovery
                    .inject_peer(lie.peer.clone());
            }
        }
    }
}

/// Instances that talk to each other over the real channel.
///
/// Making one arms the time limit of the test, as [`super::Network`] does.
pub(crate) struct Lan {
    air: Arc<Air>,
    /// Puts the announcements about, until stopped.
    announcing: Mutex<Option<tokio::task::JoinHandle<()>>>,
    root: DataDir,
    _watchdog: Watchdog,
}

impl Drop for Lan {
    fn drop(&mut self) {
        // The channels stop as they are dropped; this is for the announcing.
        if let Some(task) = lock(&self.announcing).take() {
            task.abort();
        }
    }
}

impl Lan {
    /// An empty network. Nothing is on it and nothing is sent until an
    /// instance is made.
    #[track_caller]
    pub(crate) fn new() -> Self {
        let air = Arc::new(Air::default());
        let going = Arc::clone(&air);
        let announcing = tokio::spawn(async move {
            let mut every = tokio::time::interval(ANNOUNCED_EVERY);
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                every.tick().await;
                going.announce(|_| {});
            }
        });
        Self {
            air,
            announcing: Mutex::new(Some(announcing)),
            root: DataDir::new(),
            _watchdog: Watchdog::arm(),
        }
    }

    /// An instance going by that name, with nothing in its files: its groups,
    /// and a channel of its own listening on the loopback.
    pub(crate) async fn instance(&self, name: &str) -> Instance {
        self.instance_with(name, Arc::new(RecordingHost::default()))
            .await
    }

    /// The same, with a host the test has set up beforehand.
    pub(crate) async fn instance_with(&self, name: &str, host: Arc<RecordingHost>) -> Instance {
        let running = start_over(self.root.path().join(name), host).await;
        let voice = Arc::new(Voice {
            name: name.to_string(),
            running: Mutex::new(running),
            saying: Mutex::new(Saying::AsItIs),
        });
        lock(&self.air.voices).push(Arc::clone(&voice));
        // Heard of at once, and not half a second from now.
        self.air.announce(|_| {});
        Instance {
            voice,
            air: Arc::clone(&self.air),
        }
    }

    /// A channel that is nobody's groups: it made itself a certificate for
    /// `victim`'s id, which anybody can do, so that it can announce in that
    /// name. It writes down every request handed to it, to show that none
    /// was.
    pub(crate) async fn impostor(&self, victim: &Instance, name: &str) -> Impostor {
        let channel = Arc::new(Channel::new(Arc::new(DiscoveryService::new())));
        let handed = Arc::new(AtomicUsize::new(0));
        let counting = Arc::clone(&handed);
        channel.set_handler(Arc::new(move |_| {
            counting.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(PeerResponse::ok(json!({}))) })
        }));
        listen(&channel, 0, &self.root.path().join(name), &victim.id()).await;
        let certificate = channel.identity().certificate.clone();
        let origin = origin_of(channel.status().port);
        lock(&self.air.others).push(Arc::clone(&channel));
        Impostor {
            channel,
            certificate,
            origin,
            handed,
        }
    }

    /// Makes `heard_by` see an announcement that nobody made: from now on
    /// `peer` is what its discovery holds under that instance id, over
    /// whatever the instance of that id says of itself, until [`Lan::unsay`].
    pub(crate) fn lie(&self, heard_by: &Instance, peer: DiscoveredPeer) {
        self.air.announce(|lies| {
            lies.push(Lie {
                peer,
                heard_by: heard_by.name().to_string(),
            })
        });
    }

    /// Stops the last lie that `heard_by` hears under `instance_id`.
    pub(crate) fn unsay(&self, heard_by: &Instance, instance_id: &str) {
        self.air.announce(|lies| {
            lies.retain(|lie| {
                !(lie.heard_by == heard_by.name() && lie.peer.instance_id == instance_id)
            })
        });
    }

    /// Stops every instance and every impostor made on it, and the
    /// announcing; takes the files away.
    pub(crate) async fn close(self) {
        if let Some(task) = lock(&self.announcing).take() {
            task.abort();
        }
        let voices = lock(&self.air.voices).clone();
        for voice in &voices {
            let running = voice.running();
            running.service.stop();
            running.channel.stop().await;
        }
        let others = lock(&self.air.others).clone();
        for channel in &others {
            channel.stop().await;
        }
    }
}

/// Opens an instance over `dir` and starts its channel, listening on the
/// loopback at a port nobody else has.
async fn start_over(dir: PathBuf, host: Arc<RecordingHost>) -> Running {
    let service = OnlineGroups::open(OpenOptions {
        data_dir: dir.clone(),
        host: Arc::clone(&host) as Arc<dyn HostBridge>,
    })
    .unwrap_or_else(|error| {
        panic!(
            "{}: the online groups could not be opened: {error}",
            dir.display()
        )
    });
    let discovery = Arc::new(DiscoveryService::new());
    let channel = Arc::new(Channel::new(Arc::clone(&discovery)));
    service.attach_channel(Arc::clone(&channel) as Arc<dyn PeerChannel>);
    listen(&channel, 0, &dir, service.instance_id()).await;
    service.start();
    Running {
        service,
        channel,
        discovery,
        host,
        dir,
    }
}

/// Starts `channel` over `identity_dir`, listening on the loopback where
/// `port` asks (`0`: wherever there is room). Fails the test unless it
/// listens, has nothing the matter with its record, and says somewhere this
/// machine can be reached at.
async fn listen(channel: &Channel, port: u16, identity_dir: &Path, instance_id: &str) {
    let status = channel
        .start(StartOptions {
            port,
            // The loopback and nothing else: a test must not be reached from
            // the network the user's WorldBase is on.
            bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
            data_dir: identity_dir.to_path_buf(),
            instance_id: instance_id.to_string(),
            handshake_timeout: None,
            header_timeout: None,
            request_timeout: None,
            max_connections: None,
        })
        .await;
    assert!(
        status.listening,
        "the channel did not listen on port {port}: {:?}",
        status.error
    );
    assert!(
        status.record_warning.is_none(),
        "{:?}",
        status.record_warning
    );
    // Every group row and every request carries where the channel says this
    // machine is reached. A machine with no private address of its own has
    // none to say, and what arrives from nowhere is refused: said here, once,
    // rather than as a refusal in every test that joins anything.
    assert!(
        !status.identity.base_url.is_empty(),
        "this machine has no private IPv4 address, so its channel says nowhere it can be reached"
    );
}

/// A channel that is nobody's groups, as [`Lan::impostor`] made it.
pub(crate) struct Impostor {
    channel: Arc<Channel>,
    /// The certificate it made, which names the instance it passes itself
    /// off as.
    certificate: String,
    /// Where it listens: an address of its own.
    origin: String,
    handed: Arc<AtomicUsize>,
}

impl Impostor {
    /// What it announces: the victim's id and name, its own certificate and
    /// its own address.
    pub(crate) fn announcement(&self, victim: &Instance) -> DiscoveredPeer {
        DiscoveredPeer {
            certificate: self.certificate.clone(),
            base_url: self.origin.clone(),
            address: "127.0.0.1".to_string(),
            ..victim.announcement()
        }
    }

    /// The certificate it made, as it would announce it.
    pub(crate) fn certificate(&self) -> String {
        self.certificate.clone()
    }

    /// The fingerprint of the certificate it made.
    pub(crate) fn fingerprint(&self) -> String {
        self.channel.identity().fingerprint.clone()
    }

    /// How many requests have been handed to it.
    pub(crate) fn handed(&self) -> usize {
        self.handed.load(Ordering::SeqCst)
    }
}

/// One instance on a [`Lan`]: its groups, its channel and its host.
pub(crate) struct Instance {
    voice: Arc<Voice>,
    air: Arc<Air>,
}

impl Instance {
    /// The name the test gave it.
    pub(crate) fn name(&self) -> &str {
        &self.voice.name
    }

    /// The id this instance goes by on the network.
    pub(crate) fn id(&self) -> String {
        self.voice.running().service.instance_id().to_string()
    }

    /// Where its files are.
    pub(crate) fn dir(&self) -> PathBuf {
        self.voice.running().dir
    }

    /// The host that runs its Agents, as the test set it up.
    pub(crate) fn host(&self) -> Arc<RecordingHost> {
        self.voice.running().host
    }

    /// The service of its groups.
    pub(crate) fn service(&self) -> OnlineGroups {
        self.voice.running().service
    }

    /// The channel under its groups.
    pub(crate) fn channel(&self) -> Arc<Channel> {
        self.voice.running().channel
    }

    /// The port its channel listens on.
    pub(crate) fn port(&self) -> u16 {
        self.channel().status().port
    }

    /// Where the others are told it is.
    pub(crate) fn origin(&self) -> String {
        origin_of(self.port())
    }

    /// The certificate it announces with.
    pub(crate) fn certificate(&self) -> String {
        self.channel().identity().certificate.clone()
    }

    /// The fingerprint of that certificate, as the channel counts it.
    pub(crate) fn fingerprint(&self) -> String {
        self.channel().identity().fingerprint.clone()
    }

    /// What it is announcing now.
    pub(crate) fn announcement(&self) -> DiscoveredPeer {
        self.voice.announcement()
    }

    /// What its discovery holds at the moment, as it was put there.
    pub(crate) fn heard(&self) -> Vec<DiscoveredPeer> {
        self.voice.running().discovery.status().peers
    }

    /// What is kept of `peer_id`'s list inside the service, if anything: what
    /// was read, why not, and when.
    pub(crate) fn kept_of(&self, peer_id: &str) -> Option<PeerProfile> {
        self.service()
            .shared
            .with_state(|state| state.peer_profiles.get(peer_id).cloned())
    }

    /// The channel's record of peer certificates, as written on the disk.
    /// Fails the test where there is none yet: it is written at most twice a
    /// second, so wait for the file before asking for it.
    #[track_caller]
    pub(crate) fn record(&self) -> Value {
        read_json(&self.dir().join(PINS_FILE))
    }

    /// Stops the instance: the background work of its groups, then its
    /// channel, which writes its record out and lets go of its port. From then
    /// on it says nothing, unless it was made to keep to its last word
    /// ([`Instance::freeze`]).
    pub(crate) async fn stop(&self) {
        let saying_itself = matches!(&*lock(&self.voice.saying), Saying::AsItIs);
        if saying_itself {
            *lock(&self.voice.saying) = Saying::Nothing;
        }
        let running = self.voice.running();
        running.service.stop();
        running.channel.stop().await;
    }

    /// Starts its channel again over `identity_dir`, listening where `port`
    /// asks (`0`: wherever there is room). The groups are the same groups:
    /// what was joined is still joined. It announces itself again from now on.
    pub(crate) async fn start_channel(&self, port: u16, identity_dir: &Path) {
        let running = self.voice.running();
        listen(
            &running.channel,
            port,
            identity_dir,
            running.service.instance_id(),
        )
        .await;
        running.service.start();
        self.resume();
    }

    /// The instance started again the way the application restarts it: a new
    /// service, a new channel and a new discovery over the same files, so with
    /// the same id, the same certificate and the record as it was written.
    pub(crate) async fn start_afresh(&self) {
        let before = self.voice.running();
        let made = start_over(before.dir, Arc::clone(&before.host)).await;
        *lock(&self.voice.running) = made;
        self.resume();
    }

    /// Keeps the instance to the announcement it is making now, for after it
    /// has stopped. A discovery holds an announcement for twelve seconds after
    /// the last time it heard it, and this is one that stays.
    pub(crate) fn freeze(&self) {
        let kept = self.voice.announcement();
        *lock(&self.voice.saying) = Saying::Frozen(Box::new(kept));
    }

    /// Says what it is again, if it had stopped saying anything, and is heard
    /// of at once.
    fn resume(&self) {
        let mut saying = lock(&self.voice.saying);
        if matches!(&*saying, Saying::Nothing) {
            *saying = Saying::AsItIs;
        }
        drop(saying);
        self.air.announce(|_| {});
    }

    /// Makes a call the way the host does, and returns what it was answered.
    pub(crate) async fn ask(&self, method: &str, args: Value) -> Result<Value, GroupError> {
        self.service()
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
                self.name(),
                error.message,
                error.code
            ),
        }
    }

    /// Makes a call that has to be refused, with exactly these words. Returns
    /// the code the refusal went by.
    pub(crate) async fn refused(&self, method: &str, args: Value, message: &str) -> String {
        match self.ask(method, args).await {
            Err(error) => {
                assert_eq!(
                    error.message,
                    message,
                    "{}: onlineGroups.{method} was refused with another wording",
                    self.name()
                );
                error.code
            }
            Ok(value) => panic!(
                "{}: onlineGroups.{method} was answered, with {value}",
                self.name()
            ),
        }
    }

    /// The whole state, as `onlineGroups.state` gives it.
    pub(crate) async fn state(&self) -> Value {
        self.call("state", Value::Array(Vec::new())).await
    }

    /// A group as it is on the disk, without the role read off the row.
    pub(crate) fn group(&self, group_id: &str) -> Option<GroupRecord> {
        self.service().shared.stored_group(group_id)
    }

    /// A group as it has to be there.
    #[track_caller]
    pub(crate) fn the_group(&self, group_id: &str) -> GroupRecord {
        self.group(group_id)
            .unwrap_or_else(|| panic!("{} has no group {group_id}", self.name()))
    }

    /// A group file as JSON, to compare field by field.
    pub(crate) fn group_file(&self, group_id: &str) -> Value {
        read_json(&self.dir().join(format!("groups/{group_id}.json")))
    }

    /// The inbox as it is on the disk.
    pub(crate) fn inbox(&self) -> Vec<InboxItem> {
        self.service().shared.inbox()
    }

    /// The inbox entries that are still waiting for an answer.
    pub(crate) fn pending(&self) -> Vec<InboxItem> {
        self.inbox()
            .into_iter()
            .filter(|item| item.status == InboxStatus::Pending)
            .collect()
    }

    /// Sends a request to another instance as this one over the channel, and
    /// returns what came of it there, if the channel carried it at all.
    pub(crate) async fn send(&self, request: PeerRequest) -> Result<PeerResponse, LanError> {
        self.channel().send(request).await
    }

    /// The same to `to`, sure that it was answered: the status and the body.
    pub(crate) async fn request(&self, to: &Instance, request: PeerRequest) -> (u16, Value) {
        match self
            .send(PeerRequest {
                peer_id: to.id(),
                base_url: to.origin(),
                ..request
            })
            .await
        {
            Ok(response) => (response.status, response.body),
            Err(error) => panic!(
                "{}: the request to {} did not arrive: {error}",
                self.name(),
                to.name()
            ),
        }
    }

    /// Waits until `done` holds, failing the test if it does not within a
    /// while. What is waited for comes over the channel on other tasks, so
    /// this yields.
    pub(crate) async fn wait_for(&self, what: &str, mut done: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + WAIT_AS_LONG_AS;
        while !done() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{}: timed out waiting for {what}",
                self.name()
            );
            tokio::time::sleep(LOOKED_EVERY).await;
        }
    }

    /// The same, of the state: read again and again until `done` holds of it.
    /// Reading the state is what makes a list that has gone stale be read
    /// again, as it does in the window.
    pub(crate) async fn wait_state(&self, what: &str, mut done: impl FnMut(&Value) -> bool) {
        let deadline = tokio::time::Instant::now() + WAIT_AS_LONG_AS;
        loop {
            let state = self.state().await;
            if done(&state) {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{}: timed out waiting for {what}: {}",
                self.name(),
                at(&state, "discovery.peers")
            );
            tokio::time::sleep(LOOKED_EVERY).await;
        }
    }
}

/// What is at `path` in a JSON value, as the tests read state by.
fn at<'a>(value: &'a Value, path: &str) -> &'a Value {
    let mut found = value;
    for part in path.split('.').filter(|part| !part.is_empty()) {
        found = match (found, part.parse::<usize>()) {
            (Value::Object(fields), _) => fields.get(part).unwrap_or(&Value::Null),
            (Value::Array(items), Ok(index)) => items.get(index).unwrap_or(&Value::Null),
            _ => &Value::Null,
        };
    }
    found
}
