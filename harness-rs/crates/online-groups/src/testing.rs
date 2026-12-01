//! Instances of the online groups with no network under them, for the tests.
//!
//! The channel here is a function call: a request from one instance is handed
//! straight to the handler of the instance it is for. Nothing listens on a
//! port and nothing is sent, so the tests may run while the user's own
//! WorldBase is on the network without either seeing the other. The host
//! writes down what it is asked, and answers what the test tells it to.
//!
//! What stands in for the channel keeps to what the contract says of it:
//! who a request is from is the id it is sent under, there is no way to have
//! a request arrive as from anybody else, and an instance that is turned away
//! or away altogether gets no further than the channel.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use worldbase_lan::channel::{LanError, LanIdentity, PeerChannel, PeerRequest, PeerResponse};

pub(crate) mod channel;
pub(crate) mod host;
pub(crate) mod node;
pub(crate) mod real;

use channel::MemoryChannel;

/// Where the tests keep their files while they run. Inside the repository's
/// scratch directory: not the user's data, and not the system's temporary
/// directory either.
fn scratch_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../.fangyang/scratch/lan-groups/test-data")
}

/// A directory for the files of the instances of one test, taken away when
/// the test is done with it. A test that panics leaves its files there, with
/// the test's own file in the name, to be looked at.
pub(crate) struct DataDir(PathBuf);

impl DataDir {
    /// A new directory, named after the test that asked (the file its first
    /// instance was made from) so that one left behind can be traced.
    #[track_caller]
    fn new() -> Self {
        static MADE: AtomicUsize = AtomicUsize::new(0);
        let caller = std::panic::Location::caller();
        let test = caller.file().rsplit('/').next().unwrap_or("test");
        let made = MADE.fetch_add(1, Ordering::Relaxed);
        let dir = scratch_root().join(format!("{test}-{}-{made}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("the scratch directory can be made");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for DataDir {
    fn drop(&mut self) {
        // What cannot be taken away is not worth failing a test over.
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// How long a test may take, in real time, before it is taken to be waiting
/// for something that never comes.
const TEST_LIMIT: Duration = Duration::from_secs(120);

/// Stops the test binary when the test that armed it runs for far longer than
/// any of them should. A test that waits forever is not a failing test: it
/// holds the whole run, and says nothing. This says which one, and ends it.
struct Watchdog {
    disarmed: Arc<AtomicBool>,
}

impl Watchdog {
    #[track_caller]
    fn arm() -> Self {
        let disarmed = Arc::new(AtomicBool::new(false));
        let watching = Arc::clone(&disarmed);
        let test = std::panic::Location::caller();
        std::thread::spawn(move || {
            let started = Instant::now();
            while !watching.load(Ordering::Relaxed) {
                if started.elapsed() >= TEST_LIMIT {
                    eprintln!(
                        "the test that made its network at {}:{} has been running for \
                         {} seconds: it waits for something that never comes",
                        test.file(),
                        test.line(),
                        TEST_LIMIT.as_secs()
                    );
                    std::process::exit(101);
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        });
        Self { disarmed }
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        self.disarmed.store(true, Ordering::Relaxed);
    }
}

/// Every instance a test made, and every request that went between them.
///
/// Making one arms the time limit of the test: every scenario starts here.
pub(crate) struct Network {
    root: DataDir,
    inner: Mutex<Within>,
    /// Where the next instance can be "reached": a number for its address,
    /// never a port anything listens on.
    addresses: AtomicUsize,
    _watchdog: Watchdog,
}

#[derive(Default)]
struct Within {
    /// In the order they were made.
    nodes: Vec<(String, Arc<MemoryChannel>)>,
    sent: Vec<Sent>,
    /// Requests being answered right now, and the most there ever were at
    /// once: a peer that answers slowly, and how many are waited on together.
    in_flight: usize,
    most_in_flight: usize,
    /// How many requests have been handed to a handler so far, held or
    /// answered.
    arrived: usize,
}

/// One request that arrived at an instance, and why there was no answer
/// when there was none.
#[derive(Debug, Clone)]
pub(crate) struct Sent {
    /// The name of the instance it was sent to.
    pub to: String,
    pub method: String,
    pub path: String,
    /// Why there was no answer, when there was none.
    pub error: Option<String>,
}

impl Network {
    /// An empty network.
    #[track_caller]
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            root: DataDir::new(),
            inner: Mutex::new(Within::default()),
            addresses: AtomicUsize::new(19600),
            _watchdog: Watchdog::arm(),
        })
    }

    /// Where the files of the instances of this network go.
    pub(crate) fn root(&self) -> &Path {
        self.root.path()
    }

    /// A number no other instance has, for the address of the next one.
    fn next_address(&self) -> u16 {
        self.addresses.fetch_add(1, Ordering::Relaxed) as u16
    }

    fn within<T>(&self, read: impl FnOnce(&mut Within) -> T) -> T {
        let mut within = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        read(&mut within)
    }

    /// Puts an instance on the network, or puts its channel back in place of
    /// the one it had.
    pub(crate) fn register(&self, name: &str, channel: Arc<MemoryChannel>) {
        self.within(
            |within| match within.nodes.iter_mut().find(|(known, _)| known == name) {
                Some((_, current)) => *current = channel,
                None => within.nodes.push((name.to_string(), channel)),
            },
        );
    }

    /// The channel of the instance going by that name.
    pub(crate) fn channel(&self, name: &str) -> Option<Arc<MemoryChannel>> {
        self.within(|within| {
            within
                .nodes
                .iter()
                .find(|(known, _)| known == name)
                .map(|(_, channel)| Arc::clone(channel))
        })
    }

    /// Requests being answered on the network right now.
    pub(crate) fn in_flight(&self) -> usize {
        self.within(|within| within.in_flight)
    }

    /// The most requests that were being answered at once, at any moment so
    /// far.
    pub(crate) fn most_in_flight(&self) -> usize {
        self.within(|within| within.most_in_flight)
    }

    fn entered(&self) {
        self.within(|within| {
            within.in_flight += 1;
            within.most_in_flight = within.most_in_flight.max(within.in_flight);
            within.arrived += 1;
        });
    }

    /// How many requests have reached the handler of the instance they were
    /// for so far, counting those still being answered.
    pub(crate) fn arrivals(&self) -> usize {
        self.within(|within| within.arrived)
    }

    fn left(&self) {
        self.within(|within| within.in_flight -= 1);
    }

    /// An instance that is on the network only to be seen: it answers which
    /// groups it shows the network, and nothing else. For the scenarios that
    /// need many peers at once, where a whole service per peer would be so
    /// much bookkeeping for one list of groups.
    pub(crate) fn onlooker(self: &Arc<Self>, name: &str) -> Onlooker {
        let made = self.next_address();
        let identity = LanIdentity {
            instance_id: format!("onlooker-{name}"),
            certificate: format!(
                "-----BEGIN CERTIFICATE-----\n{name}\n-----END CERTIFICATE-----\n"
            ),
            fingerprint: crate::text::sha256_hex(name.as_bytes()),
            base_url: format!("https://192.168.50.{}:{}", 10 + made % 200, 19_600 + made),
        };
        let channel = MemoryChannel::new(Arc::clone(self), name, identity, None);
        let shown = Arc::new(Mutex::new(Vec::new()));
        let answered = Arc::clone(&shown);
        channel.set_handler(Arc::new(move |request| {
            let answered = Arc::clone(&answered);
            Box::pin(async move { Ok(onlooker_answers(&request, &answered)) })
        }));
        self.register(name, Arc::clone(&channel));
        Onlooker { channel, shown }
    }

    /// The name a test gave the instance with that id.
    pub(crate) fn name_of(&self, instance_id: &str) -> Option<String> {
        self.within(|within| {
            within
                .nodes
                .iter()
                .find(|(_, channel)| channel.identity().instance_id == instance_id)
                .map(|(name, _)| name.clone())
        })
    }

    /// Hands a request to the instance it is for, as the channel would have
    /// brought it in, and returns what became of it.
    pub(crate) async fn deliver(
        &self,
        from: &MemoryChannel,
        request: worldbase_lan::channel::PeerRequest,
    ) -> Result<PeerResponse, LanError> {
        let Some(to) = self.channel_of(&request.peer_id) else {
            let nowhere = LanError::Unreachable {
                message: "not on the network".to_string(),
            };
            self.note(&request, &Err(nowhere.clone()));
            return Err(nowhere);
        };
        // The server side of the channel first: whether the sender is let in
        // at all, and what the channel there does with the request.
        let arrival = match to.receive(&from.identity().instance_id, &request.path) {
            Err(refused) => {
                self.note(&request, &Err(refused.clone()));
                return Err(refused);
            }
            Ok(arrival) => arrival,
        };
        // What the handler is given is made here, as the real channel makes
        // it: whoever sent it is who its certificate proved, never an id of
        // the request's own choosing, and the code is the sender's, of the
        // certificate the request came in on. Whatever the request said of
        // either for itself is not passed on.
        let incoming = worldbase_lan::channel::PeerRequest {
            peer_id: from.identity().instance_id.clone(),
            sender_safety_code: Some(worldbase_lan::channel::api::safety_code(
                &from.identity().fingerprint,
            )),
            ..request.clone()
        };
        let outcome = match arrival {
            channel::Arrival::Dropped => Err(LanError::Unreachable {
                message: "connection closed before an answer".to_string(),
            }),
            channel::Arrival::Failed(error) => Err(error),
            channel::Arrival::Answered(response) => Ok(response),
            channel::Arrival::Nothing => Err(LanError::Unreachable {
                message: "nothing answers there".to_string(),
            }),
            // Held where a slow instance would hold it, and counted from
            // there: to whoever sent it, that is the instance working on it.
            channel::Arrival::For(handler) => {
                self.entered();
                to.wait_at_gate(&request.path).await;
                let answered = handler(incoming).await;
                self.left();
                answered
            }
        };
        self.note(&request, &outcome);
        outcome
    }

    /// Writes down a request that went over the network, and what became of it.
    pub(super) fn note(
        &self,
        request: &worldbase_lan::channel::PeerRequest,
        outcome: &Result<PeerResponse, LanError>,
    ) {
        let to = self
            .name_of(&request.peer_id)
            .unwrap_or_else(|| request.peer_id.clone());
        self.within(|within| {
            within.sent.push(Sent {
                to,
                method: request.method.clone(),
                path: request.path.clone(),
                error: outcome.as_ref().err().map(ToString::to_string),
            })
        });
    }

    /// The instance going by that id.
    pub(super) fn channel_of(&self, instance_id: &str) -> Option<Arc<MemoryChannel>> {
        self.within(|within| {
            within
                .nodes
                .iter()
                .find(|(_, channel)| channel.identity().instance_id == instance_id)
                .map(|(_, channel)| Arc::clone(channel))
        })
    }

    /// Every request that went over the network so far, in order.
    pub(crate) fn sent(&self) -> Vec<Sent> {
        self.within(|within| within.sent.clone())
    }

    /// How many requests went to the instance named `to`, with that method,
    /// under that path.
    pub(crate) fn count(&self, to: &str, method: &str, under: &str) -> usize {
        self.sent()
            .into_iter()
            .filter(|sent| {
                sent.to == to
                    && sent.method == method
                    && sent
                        .path
                        .split('?')
                        .next()
                        .unwrap_or(&sent.path)
                        .starts_with(under)
            })
            .count()
    }
}

/// An instance that is on the network only to be seen, as
/// [`Network::onlooker`] made it.
pub(crate) struct Onlooker {
    pub channel: Arc<MemoryChannel>,
    /// The groups it shows the network when asked.
    shown: Arc<Mutex<Vec<Value>>>,
}

impl Onlooker {
    /// The id this instance goes by on the network.
    pub(crate) fn id(&self) -> String {
        self.channel.identity().instance_id.clone()
    }

    /// What it shows the network from now on.
    pub(crate) fn show(&self, groups: Vec<Value>) {
        *self.shown.lock().unwrap_or_else(PoisonError::into_inner) = groups;
    }

    /// Shows one public group by that name, and what it says of it.
    pub(crate) fn show_one(&self, name: &str) -> Value {
        let summary = json!({
            "id": format!("group-of-{}", self.channel.name()),
            "name": name,
            "icon": "🌐",
            "memberCount": 1,
            "ownerName": name,
            "joinPolicy": "approval",
        });
        self.show(vec![summary.clone()]);
        summary
    }
}

/// What an onlooker answers: its list of groups, and to anything else that
/// there is nothing there.
fn onlooker_answers(request: &PeerRequest, shown: &Mutex<Vec<Value>>) -> PeerResponse {
    let listed = request.method.eq_ignore_ascii_case("GET")
        && request.path.split('?').next().unwrap_or(&request.path) == "/api/online-groups/profile";
    if !listed {
        return PeerResponse {
            status: 404,
            body: json!({ "error": "An onlooker answers nothing but its list of groups." }),
        };
    }
    let groups = shown.lock().unwrap_or_else(PoisonError::into_inner).clone();
    PeerResponse {
        status: 200,
        body: json!({
            "instanceId": request.peer_id,
            "displayName": request.peer_id,
            "role": "",
            "avatar": "",
            "background": "aurora",
            "tags": [],
            "groups": groups,
        }),
    }
}
