//! The channel, without a network under it.
//!
//! A request from one instance is handed to the handler of the instance it
//! names, and the id it arrives under is the sender's own: that is what the
//! contract says of the real channel, that the certificate on the connection
//! says who sent it. So a test can put anybody's name in the body of a
//! request, which is what an impostor would do, but cannot make it arrive as
//! from anybody but the instance that sent it.
//!
//! It keeps a record too, as the real one does. Every instance is in it from
//! the moment it is met, with the safety code of its certificate and, where a
//! test says so, the mark of one the person has not said they know. The test
//! sets the record up; what is read off it is the service's doing.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, PoisonError, Weak};

use async_trait::async_trait;
use serde_json::Value;
use worldbase_lan::channel::{
    api, AnnouncedPeer, DiscoverySnapshot, LanError, LanIdentity, PeerChannel, PeerHandler,
    PeerLink, PeerRequest, PeerResponse,
};
use worldbase_lan::{DiscoveredPeer, DiscoveryIdentity, DISCOVERY_PORT, MULTICAST_ADDR};

use super::Network;
use crate::OnlineGroups;

/// What happens to a request in place of the answer the handler would give.
#[derive(Debug, Clone)]
pub(crate) enum Step {
    /// The connection goes before an answer comes back.
    Dropped,
    /// The channel gives up with this error.
    Fails(LanError),
    /// Answered the way the channel's own server layer answers, before any
    /// handler: with a status and a body.
    Answered(u16, Value),
}

/// Changes what this instance puts in its own announcement, as a test set up.
type Polish = Box<dyn FnMut(&mut DiscoveredPeer) + Send>;

/// What this one's record says of an instance it has met.
#[derive(Debug, Clone)]
struct Record {
    /// Of the certificate the instance is recorded by.
    code: String,
    /// Why the person has not said they know the instance, until they do.
    freshness: Option<api::Freshness>,
}

struct Within {
    /// What answers the requests that come in.
    handler: Option<PeerHandler>,
    /// The instances this one sees announcing themselves, by name.
    seen: Vec<String>,
    /// What this one makes of an instance's certificate, where it is not the
    /// usual: by name.
    links: HashMap<String, PeerLink>,
    /// Instances whose certificate is not the one this one knows them by.
    /// Requests from them are refused, and nothing is sent to them.
    distrusts: Vec<String>,
    /// What happens to the next requests, in order: the paths each one is
    /// for (`None` for any), and what happens to it.
    steps: VecDeque<(Option<String>, Step)>,
    /// Whether this instance is on at all. One that is not is reached by
    /// nobody, and announces nothing.
    online: bool,
    discovery: DiscoverySnapshot,
    /// The instance this channel is under, for what it announces.
    service: Option<OnlineGroups>,
    /// Changes what this instance puts in its own announcement.
    polish: Option<Polish>,
    /// The record of every instance this one has met, by instance id.
    records: HashMap<String, Record>,
    /// What this one says of an instance's safety code in place of the one
    /// counted off the certificate it announces with, where a test put one.
    /// `None` in it is a channel that could count none.
    said_codes: HashMap<String, Option<String>>,
    /// What the next calls to trust an instance are answered with, in order.
    /// Past these, the instance answers with a certificate that stands, at an
    /// address this one knew for it.
    retrusts: VecDeque<Result<api::RetrustOutcome, LanError>>,
    /// Every call to trust an instance: which one, and the address this one
    /// knew for it.
    retrusted: Vec<(String, String)>,
    /// What the next calls to acknowledge an instance fail with, in order.
    acknowledgements: VecDeque<LanError>,
    /// Every instance this one was asked to say it knows, in order.
    acknowledged: Vec<String>,
    /// Requests that wait where a slow instance would hold them: the paths
    /// they are under, and what lets them go.
    held: Option<Gate>,
    /// What the channel gives up with, on every request from now on.
    failing: Option<LanError>,
}

/// Where requests are held until the test lets them go.
struct Gate {
    under: Vec<String>,
    /// Opened by adding permits, of which there are none until then.
    let_go: Arc<tokio::sync::Semaphore>,
}

/// The channel of one instance in a test.
pub(crate) struct MemoryChannel {
    /// Held weakly. The network keeps every channel on it for as long as the
    /// test needs to find an instance by name; held from both sides, the two
    /// would outlive the test, and the directory of the test's files with
    /// them.
    network: Weak<Network>,
    name: String,
    identity: LanIdentity,
    within: Mutex<Within>,
}

impl std::fmt::Debug for MemoryChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryChannel")
            .field("name", &self.name)
            .field("instance_id", &self.identity.instance_id)
            .finish()
    }
}

impl MemoryChannel {
    pub(crate) fn new(
        network: Arc<Network>,
        name: &str,
        identity: LanIdentity,
        // The service under this channel, for what the instance announces;
        // `None` for one that stands there only to be seen.
        service: Option<OnlineGroups>,
    ) -> Arc<Self> {
        Arc::new(Self {
            network: Arc::downgrade(&network),
            name: name.to_string(),
            identity,
            within: Mutex::new(Within {
                handler: None,
                seen: Vec::new(),
                links: HashMap::new(),
                distrusts: Vec::new(),
                steps: VecDeque::new(),
                online: true,
                discovery: DiscoverySnapshot {
                    running: true,
                    enabled: true,
                    multicast_address: MULTICAST_ADDR.to_string(),
                    port: DISCOVERY_PORT,
                    error: None,
                    error_kind: None,
                    channel_error: None,
                },
                service,
                polish: None,
                records: HashMap::new(),
                said_codes: HashMap::new(),
                retrusts: VecDeque::new(),
                retrusted: Vec::new(),
                acknowledgements: VecDeque::new(),
                acknowledged: Vec::new(),
                held: None,
                failing: None,
            }),
        })
    }

    fn within<T>(&self, read: impl FnOnce(&mut Within) -> T) -> T {
        let mut within = self.within.lock().unwrap_or_else(PoisonError::into_inner);
        read(&mut within)
    }

    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    pub(crate) fn is_online(&self) -> bool {
        self.within(|within| within.online)
    }

    /// From now on sees the instances named announcing themselves. Each of
    /// them is met, so each is in the record from here on.
    pub(crate) fn see(&self, names: &[&str]) {
        let met = names
            .iter()
            .filter_map(|name| self.announced_code_of(name))
            .collect::<Vec<_>>();
        self.within(|within| {
            within.seen = names.iter().map(|name| (*name).to_string()).collect();
            for (instance_id, code) in met {
                within.records.entry(instance_id).or_insert_with(|| Record {
                    code,
                    freshness: None,
                });
            }
        });
    }

    /// Sees one more instance announcing itself, keeping the ones it saw.
    pub(crate) fn see_one(&self, name: &str) {
        let met = self.announced_code_of(name);
        self.within(|within| {
            if !within.seen.iter().any(|seen| seen == name) {
                within.seen.push(name.to_string());
            }
            if let Some((instance_id, code)) = met {
                within.records.entry(instance_id).or_insert_with(|| Record {
                    code,
                    freshness: None,
                });
            }
        });
    }

    /// The instances this one sees announcing themselves, by name.
    pub(crate) fn seen(&self) -> Vec<String> {
        self.within(|within| within.seen.clone())
    }

    /// An instance on the network by the name a test gave it, and the safety
    /// code of the certificate it announces with.
    fn announced_code_of(&self, name: &str) -> Option<(String, String)> {
        let other = self.network()?.channel(name)?;
        Some((
            other.identity().instance_id.clone(),
            api::safety_code(&other.identity().fingerprint),
        ))
    }

    /// The safety code of the certificate an instance announces with, which
    /// is the one it is recorded by in a test: the only one it has.
    fn announced_code(&self, instance_id: &str) -> String {
        self.network()
            .and_then(|network| network.channel_of(instance_id))
            .map(|other| api::safety_code(&other.identity().fingerprint))
            .unwrap_or_else(|| api::safety_code(instance_id))
    }

    /// Puts an instance in the record where it is not there yet, as the real
    /// channel does the first time an instance proves itself to this one.
    fn met(&self, instance_id: &str) {
        let code = self.announced_code(instance_id);
        self.within(|within| {
            within
                .records
                .entry(instance_id.to_string())
                .or_insert_with(|| Record {
                    code,
                    freshness: None,
                });
        });
    }

    /// The record marks the instance: one the person has not said they know,
    /// either because it was recorded for the first time only lately, or
    /// because it was recorded by another certificate since. `None` is the
    /// mark of an instance the person knows.
    pub(crate) fn mark(&self, instance_id: &str, freshness: Option<api::Freshness>) {
        self.met(instance_id);
        self.within(|within| {
            if let Some(record) = within.records.get_mut(instance_id) {
                record.freshness = freshness;
            }
        });
    }

    /// What this one says of an instance's safety code in its list, in place
    /// of the one counted off the certificate the instance announces with.
    /// `None`: the channel could count none, as for a certificate that does
    /// not read or names another instance.
    pub(crate) fn say_code(&self, instance_id: &str, code: Option<String>) {
        self.within(|within| {
            within.said_codes.insert(instance_id.to_string(), code);
        });
    }

    /// What the next calls to trust an instance are answered with, in order;
    /// after these, every call is answered as the real channel would answer
    /// one where the instance showed a certificate that stood.
    pub(crate) fn retrust_answers(&self, answers: Vec<Result<api::RetrustOutcome, LanError>>) {
        self.within(|within| within.retrusts.extend(answers));
    }

    /// Every call to trust an instance: the instance, and the address this
    /// one said it knew for it.
    pub(crate) fn retrusted(&self) -> Vec<(String, String)> {
        self.within(|within| within.retrusted.clone())
    }

    /// The next calls to say an instance is known fail with these, in order.
    pub(crate) fn acknowledgements_fail_with(&self, errors: Vec<LanError>) {
        self.within(|within| within.acknowledgements.extend(errors));
    }

    /// Every instance this one was asked to say it knows, in order.
    pub(crate) fn acknowledged(&self) -> Vec<String> {
        self.within(|within| within.acknowledged.clone())
    }

    /// What this instance makes of another one's certificate from now on.
    pub(crate) fn set_link(&self, name: &str, link: PeerLink) {
        self.within(|within| within.links.insert(name.to_string(), link));
    }

    /// No longer knows the instance by any certificate in particular, as
    /// after the person said to trust it.
    pub(crate) fn secure(&self, name: &str) {
        self.within(|within| within.links.remove(name));
    }

    /// The instance named shows a certificate this one does not know it by.
    /// Nothing is sent to it, and nothing from it is let in.
    pub(crate) fn distrust(&self, instance_id: &str) {
        self.within(|within| within.distrusts.push(instance_id.to_string()));
    }

    /// Takes this instance off the network: it announces nothing and is
    /// reached by nobody.
    pub(crate) fn go_offline(&self) {
        self.within(|within| within.online = false);
    }

    pub(crate) fn come_online(&self) {
        self.within(|within| within.online = true);
    }

    /// What happens to the next requests that arrive here instead of the
    /// answer the handler would give, in the order given.
    pub(crate) fn script(&self, steps: Vec<Step>) {
        self.within(|within| {
            within
                .steps
                .extend(steps.into_iter().map(|step| (None, step)))
        });
    }

    /// The same, for the next request that arrives here under `path`: whatever
    /// else arrives in between is answered as usual.
    pub(crate) fn drop_next_under(&self, path: &str) {
        self.within(|within| {
            within
                .steps
                .push_back((Some(path.to_string()), Step::Dropped))
        });
    }

    /// The channel gives up on the next request that arrives here, with this
    /// error.
    pub(crate) fn fail_next_with(&self, error: LanError) {
        self.script(vec![Step::Fails(error)]);
    }

    /// The next request that arrives here under `path` is answered with this
    /// status and body in place of what the handler would have said: the
    /// other side giving an answer of its own making.
    pub(crate) fn answer_next_under(&self, path: &str, status: u16, body: Value) {
        self.within(|within| {
            within
                .steps
                .push_back((Some(path.to_string()), Step::Answered(status, body)))
        });
    }

    /// From now on the channel gives up on every request that arrives here,
    /// with this error: an instance that is on the network and answers
    /// nothing.
    pub(crate) fn fail_always(&self, error: LanError) {
        self.within(|within| within.failing = Some(error));
    }

    /// Answers again.
    pub(crate) fn stop_failing(&self) {
        self.within(|within| within.failing = None);
    }

    /// Holds the requests that arrive under `path` where a slow instance
    /// would hold them: in its handler, answer pending, until
    /// [`MemoryChannel::release`].
    pub(crate) fn hold_under(&self, path: &str) {
        self.within(|within| match &mut within.held {
            Some(gate) => gate.under.push(path.to_string()),
            None => {
                within.held = Some(Gate {
                    under: vec![path.to_string()],
                    let_go: Arc::new(tokio::sync::Semaphore::new(0)),
                })
            }
        });
    }

    /// Lets go of everything held, and holds nothing from now on.
    pub(crate) fn release(&self) {
        let let_go = self.within(|within| within.held.take().map(|gate| gate.let_go));
        if let Some(let_go) = let_go {
            let_go.add_permits(1_000);
        }
    }

    /// Waits at the gate for `path`, if the request is held there.
    pub(super) async fn wait_at_gate(&self, path: &str) {
        let let_go = self.within(|within| {
            within
                .held
                .as_ref()
                .filter(|gate| gate.under.iter().any(|under| path.starts_with(under)))
                .map(|gate| Arc::clone(&gate.let_go))
        });
        if let Some(let_go) = let_go {
            // The permit is not given back: the gate is opened by letting go
            // of everything at once, not one at a time.
            let _ = let_go.acquire().await.map(|permit| permit.forget());
        }
    }

    /// What this instance says of discovery when asked.
    pub(crate) fn set_discovery(&self, discovery: DiscoverySnapshot) {
        self.within(|within| within.discovery = discovery);
    }

    /// Changes what this instance announces, after what is true: the way an
    /// older version, or a careless one, puts more in its announcement than
    /// it should.
    pub(crate) fn polish(&self, change: impl FnMut(&mut DiscoveredPeer) + Send + 'static) {
        self.within(|within| within.polish = Some(Box::new(change)));
    }

    /// Every instance in the record of this one, with the mark it is under.
    pub(crate) fn records(&self) -> Vec<(String, Option<api::Freshness>)> {
        self.within(|within| {
            within
                .records
                .iter()
                .map(|(instance_id, record)| (instance_id.clone(), record.freshness))
                .collect()
        })
    }

    /// What this instance would announce right now.
    pub(crate) fn announcement(&self) -> DiscoveredPeer {
        let card = self.within(|within| {
            within
                .service
                .as_ref()
                .map(|service| service.discovery_identity())
        });
        let card = card.unwrap_or_else(|| DiscoveryIdentity {
            instance_id: self.identity.instance_id.clone(),
            display_name: self.name.clone(),
            role: String::new(),
            avatar: String::new(),
            background: "aurora".to_string(),
            tags: Vec::new(),
            base_url: self.identity.base_url.clone(),
            app_version: String::new(),
            hostname: self.name.clone(),
            capabilities: Vec::new(),
            certificate: self.identity.certificate.clone(),
            groups: Vec::new(),
        });
        let mut announced = DiscoveredPeer {
            instance_id: card.instance_id,
            display_name: card.display_name,
            role: card.role,
            avatar: card.avatar,
            background: card.background,
            tags: card.tags,
            base_url: if card.base_url.is_empty() {
                self.identity.base_url.clone()
            } else {
                card.base_url
            },
            app_version: card.app_version,
            hostname: card.hostname,
            capabilities: card.capabilities,
            certificate: if card.certificate.is_empty() {
                self.identity.certificate.clone()
            } else {
                card.certificate
            },
            // Never in an announcement: asked for over the channel.
            groups: Vec::new(),
            address: "127.0.0.1".to_string(),
            last_seen_at: crate::text::now_iso(),
            online: true,
            link: None,
        };
        self.within(|within| {
            if let Some(polish) = within.polish.as_mut() {
                polish(&mut announced);
            }
        });
        announced
    }

    /// What this instance makes of the instance named, when it is seen at
    /// all: `None` for one that is not announcing itself here.
    fn link_to(&self, instance_id: &str) -> Option<PeerLink> {
        // Asked in two goes, holding nothing of this one while the others are
        // asked: two instances each reading the other's list at the same
        // moment must not wait on each other.
        let (seen, distrusted) = self.within(|within| {
            (
                within.seen.clone(),
                within.distrusts.iter().any(|known| known == instance_id),
            )
        });
        if distrusted {
            return Some(PeerLink::Untrusted);
        }
        let is_seen = seen.iter().any(|name| {
            self.network()
                .and_then(|network| network.channel(name))
                .is_some_and(|other| {
                    other.is_online() && other.identity().instance_id == instance_id
                })
        });
        if !is_seen {
            return None;
        }
        let name = self.name_of(instance_id);
        Some(self.within(|within| within.links.get(&name).copied().unwrap_or(PeerLink::Secure)))
    }

    /// The name a test gave the instance with that id, or the id itself when
    /// there is none on the network by it.
    fn name_of(&self, instance_id: &str) -> String {
        self.network()
            .and_then(|network| network.name_of(instance_id))
            .unwrap_or_else(|| instance_id.to_string())
    }

    /// The channel's server side: whether the instance that sent the request
    /// is let in, what the channel itself does with it, and what answers it.
    ///
    /// The connection going, or the channel's own server layer answering, is
    /// on this side: it happens to a request that arrives, whoever sent it.
    pub(super) fn receive(&self, from: &str, path: &str) -> Result<Arrival, LanError> {
        // Whoever reaches this one proves itself on the way, so it is met.
        self.met(from);
        self.within(|within| {
            if within.distrusts.iter().any(|known| known == from) {
                // As the real channel does, before any handler: nothing of
                // the request is looked at.
                return Err(LanError::Untrusted {
                    message: "需要有效的实例证书。".to_string(),
                });
            }
            if !within.online {
                return Ok(Arrival::Nothing);
            }
            if let Some(error) = within.failing.clone() {
                return Ok(Arrival::Failed(error));
            }
            Ok(match take_step(within, path) {
                Some(Step::Dropped) => Arrival::Dropped,
                Some(Step::Fails(error)) => Arrival::Failed(error),
                Some(Step::Answered(status, body)) => {
                    Arrival::Answered(PeerResponse { status, body })
                }
                None => match within.handler.clone() {
                    Some(handler) => Arrival::For(handler),
                    None => Arrival::Nothing,
                },
            })
        })
    }
}

/// What became of a request when it arrived, before any handler.
pub(super) enum Arrival {
    /// The connection went before an answer came back.
    Dropped,
    /// The channel gave up with this error.
    Failed(LanError),
    /// Answered by the channel's own server layer, with a status and a body.
    Answered(PeerResponse),
    /// Nothing answers there: no handler was ever put in.
    Nothing,
    /// For the handler.
    For(PeerHandler),
}

/// Takes what was scripted for the next request under this path, if any.
fn take_step(within: &mut Within, path: &str) -> Option<Step> {
    let next = within
        .steps
        .iter()
        .position(|(under, _)| match under.as_ref() {
            Some(under) => path.starts_with(under),
            None => true,
        });
    next.and_then(|at| within.steps.remove(at))
        .map(|(_, step)| step)
}

#[async_trait]
impl PeerChannel for MemoryChannel {
    fn identity(&self) -> &LanIdentity {
        &self.identity
    }

    fn discovery(&self) -> DiscoverySnapshot {
        self.within(|within| within.discovery.clone())
    }

    fn peers(&self) -> Vec<AnnouncedPeer> {
        let seen = self.within(|within| within.seen.clone());
        seen.into_iter()
            .filter_map(|name| {
                let other = self.network()?.channel(&name)?;
                // One that is off announces nothing, so it is not listed.
                if !other.is_online() {
                    return None;
                }
                let peer = other.announcement();
                let link = self.link_to(&peer.instance_id)?;
                let (freshness, safety_code) = self.within(|within| {
                    // As the real one does: the mark only of an instance that
                    // can be talked to, and the code of the certificate it
                    // announces with wherever one could be counted off it.
                    let freshness = match link {
                        PeerLink::Secure => within
                            .records
                            .get(&peer.instance_id)
                            .and_then(|record| record.freshness),
                        _ => None,
                    };
                    let safety_code = match link {
                        PeerLink::Secure | PeerLink::Untrusted => within
                            .said_codes
                            .get(&peer.instance_id)
                            .cloned()
                            .unwrap_or_else(|| {
                                Some(api::safety_code(&other.identity().fingerprint))
                            }),
                        _ => None,
                    };
                    (freshness, safety_code)
                });
                Some(AnnouncedPeer {
                    peer,
                    link,
                    freshness,
                    safety_code,
                })
            })
            .collect()
    }

    async fn send(&self, request: PeerRequest) -> Result<PeerResponse, LanError> {
        // Before anything leaves: a peer that is announcing itself with a
        // link that is not secure is not sent to at all.
        match self.link_to(&request.peer_id) {
            Some(PeerLink::Untrusted) => {
                return Err(LanError::Untrusted {
                    message: "certificate other than the one recorded".to_string(),
                })
            }
            Some(PeerLink::Outdated) => {
                return Err(LanError::Untrusted {
                    message: "no certificate announced".to_string(),
                })
            }
            Some(PeerLink::Invalid) => {
                return Err(LanError::Untrusted {
                    message: "certificate does not name the instance".to_string(),
                })
            }
            Some(PeerLink::Secure) | None => {}
        }
        // Whoever is sent to proves itself in answering, so it is met.
        self.met(&request.peer_id);
        // Gone only once the test has let go of the network, with a request
        // still under way: to whoever sent it, that is nobody answering.
        let Some(network) = self.network() else {
            return Err(LanError::Unreachable {
                message: "the test's network is gone".to_string(),
            });
        };
        network.deliver(self, request).await
    }

    fn known(&self, peer_id: &str) -> Option<api::KnownPeer> {
        // This instance is in nobody's record as somebody to say they know.
        if peer_id == self.identity.instance_id {
            return None;
        }
        self.within(|within| {
            within.records.get(peer_id).map(|record| api::KnownPeer {
                safety_code: record.code.clone(),
                freshness: record.freshness,
            })
        })
    }

    async fn retrust(
        &self,
        peer_id: &str,
        known_url: &str,
    ) -> Result<api::RetrustOutcome, LanError> {
        let name = self.name_of(peer_id);
        self.within(|within| {
            within
                .retrusted
                .push((peer_id.to_string(), known_url.to_string()))
        });
        let answered = self
            .within(|within| within.retrusts.pop_front())
            .unwrap_or(Ok(api::RetrustOutcome::Replaced {
                at_known_address: true,
            }));
        if let Ok(api::RetrustOutcome::Replaced { .. }) = answered {
            // What follows in the real one: the certificate that stood is the
            // one the instance is recorded by from now on, it can be talked
            // to again, and it is marked until the person says they know it.
            let code = self.announced_code(peer_id);
            self.within(|within| {
                within.distrusts.retain(|known| known != peer_id);
                within.links.remove(&name);
                within.records.insert(
                    peer_id.to_string(),
                    Record {
                        code,
                        freshness: Some(api::Freshness::IdentityChanged),
                    },
                );
            });
        }
        answered
    }

    async fn acknowledge(&self, peer_id: &str) -> Result<(), LanError> {
        self.within(|within| within.acknowledged.push(peer_id.to_string()));
        if let Some(error) = self.within(|within| within.acknowledgements.pop_front()) {
            return Err(error);
        }
        // Nothing comes of it for an instance that is not in the record.
        self.within(|within| {
            if let Some(record) = within.records.get_mut(peer_id) {
                record.freshness = None;
            }
        });
        Ok(())
    }

    fn set_handler(&self, handler: PeerHandler) {
        self.within(|within| within.handler = Some(handler));
    }
}

impl MemoryChannel {
    /// The network this channel is on, for as long as the test that made it
    /// holds on to it.
    pub(super) fn network(&self) -> Option<Arc<Network>> {
        Weak::upgrade(&self.network)
    }

    /// What the handler answers a request exactly as it is written, whoever it
    /// says sent it.
    ///
    /// The channel never hands a handler such a request: it makes the sender
    /// over from the certificate first. This is for proving that nothing is
    /// answered to a request that names no sender, should one get that far.
    pub(super) async fn answer_as_written(&self, request: PeerRequest) -> Option<PeerResponse> {
        let handler = self.within(|within| within.handler.clone())?;
        // The service never gives up on a request: it answers with a status.
        handler(request).await.ok()
    }
}
