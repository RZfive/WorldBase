//! The other end of the channel: this instance sending requests to the others.
//!
//! The certificate on the far side is self-signed, so it cannot be left to the
//! usual check, which wants a chain leading to somebody both sides already
//! trust. It is checked instead inside the TLS handshake, by
//! [`PinningVerifier`]: the certificate has to read, hold at the moment, name
//! the instance the request is for, and be the one that instance is known by
//! here.
//!
//! When it is not, the handshake fails and nothing of the request has left
//! this instance. That is the structure of rustls and not something arranged
//! here: nothing is written on a connection before its handshake is complete,
//! and a handshake that fails in the certificate check is a handshake that
//! never completes.
//!
//! The same goes for every other way a connection can fail, and that is kept
//! apart from a request that was sent and not answered: whoever has another
//! address for the same instance may send there if the request never left,
//! and may not if it may have been had.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, Method};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::WebPkiSupportedAlgorithms;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde_json::Value;

use super::address::LanUrl;
use super::identity::{self, TlsIdentity};
use super::pins::{Pins, Verdict};
use super::util;
use super::{LanError, PeerResponse};

/// How long a request may take, start to answer read, unless the caller says
/// otherwise. The same as before the move into Rust.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(8);
/// How long a connection may take to be established, the TLS handshake
/// included, for a request with the time to spare: [`connect_time`] says how
/// much of a request's time that is. A probe is given the same.
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a connection is kept open and unused, in case of another request.
const IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const TOO_LARGE_ANSWER: &str = "对方的应答超过了大小上限。";
const CONNECT_TIMED_OUT: &str = "连接对方超时，请求没有发出去。";

/// The most answer, in bytes, that is read whole for any path but a profile.
/// A snapshot or an attachment is nowhere near it; an answer that goes on
/// past it is not an answer but somebody sending.
pub const ANSWER_LIMIT: usize = 8 * 1024 * 1024;
/// A maximum 6 MiB file becomes exactly 8 MiB of Base64, plus JSON metadata.
pub const FILE_ANSWER_LIMIT: usize = ANSWER_LIMIT + 16 * 1024;
/// The most a profile may be: a name, a few tags, an avatar and the list of
/// groups. It is read for every instance announcing itself, and from
/// whichever of them says so.
pub const PROFILE_LIMIT: usize = 256 * 1024;

/// How long the connection for a request with `timeout` to spare may take.
///
/// Never as long as the request, and three quarters of it where the request
/// has less to spare than [`CONNECT_TIMEOUT`]. A request that ran out of time
/// while its connection was still being made could not be told from one that
/// had been sent and was waiting for its answer: both would be a request
/// whose time ran out. So the connection is always given up on first, and
/// when it is, nothing but the connection is known to have failed. That is
/// what lets a short request go on to another address when the first only
/// takes the connection and says nothing.
fn connect_time(timeout: Duration) -> Duration {
    CONNECT_TIMEOUT.min(timeout.mul_f64(0.75))
}

/// A request that did not get its answer: what to say of it, and whether it
/// can have reached the other side.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NoAnswer {
    /// What to say of it, in the terms the caller thinks in.
    pub said: LanError,
    /// Whether the request is known not to have left this instance: it failed
    /// while its connection was being made, the TLS handshake included, or
    /// before one was so much as made. Only such a request may be sent to
    /// another address for the same instance. One that was sent may have been
    /// had and carried out, and sent again it would be done twice.
    pub never_left: bool,
}

impl From<NoAnswer> for LanError {
    fn from(no_answer: NoAnswer) -> Self {
        no_answer.said
    }
}

/// The most answer, in bytes, that is read for a path.
pub fn answer_limit(path: &str) -> usize {
    // The query is no part of what a request is for.
    let route = path.split('?').next().unwrap_or(path);
    if route.ends_with("/profile") {
        PROFILE_LIMIT
    } else if route.starts_with("/api/online-groups/") && route.split('/').nth(4) == Some("files") {
        FILE_ANSWER_LIMIT
    } else {
        ANSWER_LIMIT
    }
}

/// Why a certificate was refused. Kept apart from the words it is reported
/// in, which are put together for the request that asks.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Fault {
    /// It does not read as an instance's certificate, or it does not hold at the moment.
    Unreadable,
    /// It names another instance than the one asked for.
    WrongName { claims: String },
    /// It is not the certificate the instance is known by here.
    Conflict,
    /// The instance is not known here, and cannot come to be: the record is
    /// full, with nobody in it to give way for it.
    NoRoom,
}

impl Fault {
    /// The refusal in the words the person reads.
    fn reported(&self, wanted: &str) -> LanError {
        let message = match self {
            Self::Unreadable => "对方的实例证书无效，已拒绝连接。".to_string(),
            Self::WrongName { claims } => {
                format!("对方自称“{claims}”，而不是要连接的“{wanted}”，已拒绝连接。")
            }
            Self::Conflict => {
                format!("对方自称“{wanted}”，但证书和之前记录的不一致，已拒绝连接。")
            }
            Self::NoRoom => {
                format!("对方自称“{wanted}”，是第一次见到；但本机的固定记录已满，腾不出位置记下它，已拒绝连接。")
            }
        };
        LanError::Untrusted { message }
    }
}

/// Checks the certificate the other side of a connection shows.
///
/// There is one per instance reached, and it expects exactly that instance.
/// The signature checks of the handshake are left to rustls and ring: what is
/// judged here is who the certificate belongs to, not whether it was signed
/// right.
struct PinningVerifier {
    /// The instance the request is for. The certificate has to name it.
    expected: String,
    pins: Arc<Pins>,
    algorithms: WebPkiSupportedAlgorithms,
    /// The last refusal and when it happened. A request whose connection fails
    /// reads it to tell "not who it says" from "not there", which to a
    /// connection error look the same.
    last_refusal: Arc<Mutex<Option<(Instant, Fault)>>>,
}

impl std::fmt::Debug for PinningVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The instance expected and no more: the record is other people's instance ids, and long.
        f.debug_struct("PinningVerifier")
            .field("expected", &self.expected)
            .finish_non_exhaustive()
    }
}

impl ServerCertVerifier for PinningVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        match self.fault(end_entity, intermediates, now) {
            None => Ok(ServerCertVerified::assertion()),
            Some(fault) => {
                // Debug and no more: whoever answers at the address dialed can show a certificate for nothing. Why one that does not read does not was said where it was read; this says which instance was asked for.
                tracing::debug!(
                    asked_for = %self.expected,
                    fault = ?fault,
                    "the certificate the other side showed is refused"
                );
                *util::lock(&self.last_refusal) = Some((Instant::now(), fault));
                // What this error says never reaches the caller in one piece; the refusal is reported through `last_refusal`.
                Err(rustls::Error::General(
                    "the certificate the other side showed was refused".to_string(),
                ))
            }
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

impl PinningVerifier {
    /// Why the certificate is refused, or `None` if it is the instance's.
    fn fault(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Option<Fault> {
        // A chain is not an instance's certificate, whoever else is in it.
        if !intermediates.is_empty() {
            return Some(Fault::Unreadable);
        }
        // Each of these is a reason to stop, and the first one found is the one reported.
        // Read with the clock the handshake goes by, which says why not: read, time and key type apart.
        let moment =
            DateTime::<Utc>::from_timestamp(now.as_secs() as i64, 0).unwrap_or_else(Utc::now);
        let certificate = match identity::examine(end_entity.as_ref(), moment) {
            Ok(certificate) => certificate,
            Err(_) => return Some(Fault::Unreadable),
        };
        if certificate.instance_id() != self.expected {
            return Some(Fault::WrongName {
                claims: certificate.instance_id().to_string(),
            });
        }
        // The record is brought up to date here, at the handshake at which the certificate proved it holds its key: the policy of who is recorded is the caller's, and this is where it is kept to.
        match self
            .pins
            .pin(certificate.instance_id(), certificate.fingerprint(), "")
        {
            Verdict::Other => Some(Fault::Conflict),
            Verdict::NoRoom => Some(Fault::NoRoom),
            Verdict::Same | Verdict::First => None,
        }
    }
}

/// This instance's requests to one other instance.
///
/// There is one per instance reached and the connections in it are never
/// shared with another: a kept-alive connection was verified for the instance
/// it was opened for, and may only ever carry that instance's requests.
pub struct PeerClient {
    /// The instance every request on this client is for.
    peer_id: String,
    pins: Arc<Pins>,
    /// The TLS configuration behind every client below: the one that checks
    /// the certificate against the record.
    tls: Arc<rustls::ClientConfig>,
    /// A client for each length of time a request has allowed for its
    /// connection, made the first time one asks for that. A client's time for
    /// connecting is settled when it is made, and [`connect_time`] is settled
    /// per request.
    http: Mutex<HashMap<(Duration, bool), Client>>,
    last_refusal: Arc<Mutex<Option<(Instant, Fault)>>>,
    /// How many bytes of answers were read off connections, whole. The tests
    /// look at it to see that an answer is let go of where it passes the limit.
    #[cfg(test)]
    consumed: std::sync::atomic::AtomicUsize,
}

impl PeerClient {
    /// A client for the requests of `identity` to `peer_id`, checked against `pins`.
    pub fn new(identity: &TlsIdentity, pins: Arc<Pins>, peer_id: &str) -> anyhow::Result<Self> {
        let verifier = Arc::new(PinningVerifier {
            expected: peer_id.to_string(),
            pins: pins.clone(),
            algorithms: super::provider().signature_verification_algorithms,
            last_refusal: Arc::new(Mutex::new(None)),
        });
        let last_refusal = verifier.last_refusal.clone();
        let (certificate, private_key) = identity.tls_pair();
        let mut tls = rustls::ClientConfig::builder_with_provider(super::provider())
            .with_safe_default_protocol_versions()?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_client_auth_cert(certificate, private_key)?;
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        // No resumption. A resumed connection would carry a certificate over from the connection it was resumed from instead of proving one again on this one.
        tls.resumption = rustls::client::Resumption::disabled();
        Ok(Self {
            peer_id: peer_id.to_string(),
            pins,
            tls: Arc::new(tls),
            http: Mutex::new(HashMap::new()),
            last_refusal,
            #[cfg(test)]
            consumed: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    /// The client for requests whose connection may take `connect_timeout`.
    /// Made on the first request that allows that, and the same one for every
    /// later request that does, with the connections it keeps.
    fn http(&self, connect_timeout: Duration, account_relay: bool) -> anyhow::Result<Client> {
        let mut clients = util::lock(&self.http);
        if let Some(client) = clients.get(&(connect_timeout, account_relay)) {
            return Ok(client.clone());
        }
        let client = Client::builder()
            .use_preconfigured_tls(self.tls.as_ref().clone())
            // Nothing a request asks for could legitimately be somewhere else: a peer that sends it elsewhere is not being followed.
            .redirect(reqwest::redirect::Policy::none())
            // A proxy in the environment is for the internet, and would be given everything a request carries.
            .no_proxy()
            .http1_only()
            .https_only(true)
            .connect_timeout(connect_timeout)
            // Retire pooled relay sockets before an idle shard can lose
            // ephemeral stream state. LAN clients keep their usual timeout.
            .pool_idle_timeout(if account_relay {
                // The idle reaper itself can run one interval late.
                Duration::from_secs(4)
            } else {
                IDLE_TIMEOUT
            })
            .tcp_nodelay(true)
            .build()?;
        clients.insert((connect_timeout, account_relay), client.clone());
        Ok(client)
    }

    /// Send one request to `target` and read the whole of the answer.
    ///
    /// The answer is returned whatever its status. What a status means is the
    /// caller's business. It is bounded all the same, by the path it is for:
    /// one that says it is larger is not read at all, and one that turns out
    /// larger as it comes is let go of where it passes the limit.
    ///
    /// `timeout` is the request's whole time, the connection included. The
    /// connection is given up on before that, by [`connect_time`], so that a
    /// request whose whole time ran out is one that was sent.
    pub async fn send(
        &self,
        target: &LanUrl,
        method: Method,
        path: &str,
        access_token: Option<&str>,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<PeerResponse, NoAnswer> {
        self.send_route(
            target,
            method,
            path,
            access_token,
            body,
            timeout,
            true,
            false,
        )
        .await
    }

    pub async fn send_relay(
        &self,
        target: &LanUrl,
        method: Method,
        request: &super::PeerRequest,
        timeout: Duration,
        pooled: bool,
    ) -> Result<PeerResponse, NoAnswer> {
        self.send_route(
            target,
            method,
            &request.path,
            request.access_token.as_deref(),
            request.body.as_ref(),
            timeout,
            false,
            !pooled,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_route(
        &self,
        target: &LanUrl,
        method: Method,
        path: &str,
        access_token: Option<&str>,
        body: Option<&Value>,
        timeout: Duration,
        record_address: bool,
        close_after: bool,
    ) -> Result<PeerResponse, NoAnswer> {
        // A pooled relay request has no fallback address. One client per
        // peer also allows short roster updates to reuse the message tunnel.
        let connect_timeout = if !record_address && !close_after {
            CONNECT_TIMEOUT
        } else {
            connect_time(timeout)
        };
        let http = self
            .http(connect_timeout, !record_address && !close_after)
            .map_err(|error| NoAnswer {
                said: LanError::Internal {
                    message: format!("无法建立到 {} 的加密连接：{error:#}", self.peer_id),
                },
                never_left: true,
            })?;
        let mut outgoing = http
            .request(method, format!("{}{path}", target.origin()))
            .header(ACCEPT, "application/json")
            .timeout(timeout);
        if close_after {
            // A relay proxy is private to one request. Do not keep its ephemeral
            // loopback port in the HTTP idle pool or hold a tunnel afterwards.
            outgoing = outgoing.header("Connection", "close");
        }
        if let Some(body) = body {
            // A `Value` is always JSON, so this cannot fail; an empty body would be an invalid one, not an absent one.
            outgoing = outgoing
                .header(CONTENT_TYPE, "application/json")
                .body(serde_json::to_vec(body).unwrap_or_default());
        }
        // Nothing is sent for an empty token, as for none: a header saying `Bearer` and no more is no token at the other end either.
        if let Some(token) = access_token.filter(|token| !token.is_empty()) {
            // Only what a header carries as text, since that is how the other side reads it. Anything else goes over the wire and comes to nothing there, so it is better not sent than sent wrong.
            if !token.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
                return Err(NoAnswer {
                    said: LanError::Internal {
                        message: "访问令牌里有无法放进请求头的字符。".to_string(),
                    },
                    never_left: true,
                });
            }
            let authorization =
                HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| NoAnswer {
                    said: LanError::Internal {
                        message: "访问令牌里有无法放进请求头的字符。".to_string(),
                    },
                    never_left: true,
                })?;
            outgoing = outgoing.header(AUTHORIZATION, authorization);
        }

        let started = Instant::now();
        let mut response = match outgoing.send().await {
            Ok(response) => response,
            Err(error) => return Err(self.reported(error, started, false)),
        };
        let status = response.status().as_u16();
        let too_large = || NoAnswer {
            said: LanError::Internal {
                message: TOO_LARGE_ANSWER.to_string(),
            },
            // The answer was begun, so the request was had.
            never_left: false,
        };
        // Said in the headers to be too large, and so not read at all. Dropping the answer closes the connection it was coming on.
        let limit = answer_limit(path);
        if response
            .content_length()
            .is_some_and(|length| length > limit as u64)
        {
            return Err(too_large());
        }
        let mut bytes = Vec::new();
        loop {
            let chunk = match response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(error) => return Err(self.reported(error, started, true)),
            };
            // Counted as it comes, since the headers may say anything: what is held never passes the limit by more than the one piece it arrived in.
            #[cfg(test)]
            self.consumed
                .fetch_add(chunk.len(), std::sync::atomic::Ordering::Relaxed);
            let held = bytes.len() + chunk.len();
            if held > limit {
                return Err(too_large());
            }
            // Up to half the limit the buffer grows as buffers do, by doubling. Past that it is given only what is asked for, in steps that stop at the limit: an answer just under the limit is then held in a buffer the size of it, and not of twice it.
            if bytes.capacity() < held {
                if bytes.capacity() >= limit / 2 {
                    let step = (limit - bytes.capacity()).min(limit / 8);
                    bytes.reserve_exact((held - bytes.len()).max(step));
                } else {
                    bytes.reserve(chunk.len());
                }
            }
            bytes.extend_from_slice(&chunk);
        }
        // Where the instance proved itself. The connection this answer came on was verified for it, and this is the address that was dialed.
        if record_address {
            if let Some(fingerprint) = self.pins.fingerprint_of(&self.peer_id) {
                self.pins.pin(&self.peer_id, &fingerprint, &target.origin());
            }
        }
        // An answer that is not JSON leaves the status to be reported on its own, which is enough.
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        Ok(PeerResponse { status, body })
    }

    /// A failure to reach or read the other side, in the terms the caller
    /// thinks in. `answered` says whether the other side had begun to answer:
    /// past that point the fault is a broken connection, not an absent peer.
    fn reported(&self, error: reqwest::Error, started: Instant, answered: bool) -> NoAnswer {
        if error.is_connect() {
            // A refusal recorded since this request began is this request's, when this request is the one that could not connect: the handshake it failed in refused the certificate.
            let refusal = util::lock(&self.last_refusal).clone();
            if let Some((at, fault)) = refusal {
                if at >= started {
                    return NoAnswer {
                        said: fault.reported(&self.peer_id),
                        never_left: true,
                    };
                }
            }
            // The connection could not be made, the TLS handshake included, so nothing of the request has left this instance. Said apart when it was the connection's own time that ran out: a request that ran out of its time is another thing, and may have been sent.
            let message = if error.is_timeout() {
                CONNECT_TIMED_OUT.to_string()
            } else {
                format!("无法连接到对方：{}", util::root_cause(&error))
            };
            return NoAnswer {
                said: LanError::Unreachable { message },
                never_left: true,
            };
        }
        // The request's own time running out, or the connection's after the answer began: both are the other side not being there in time. The connection was made by then, since it is given up on before the request's time is up: so the request was sent, and may well have been carried out.
        if error.is_timeout() {
            return NoAnswer {
                said: LanError::Timeout,
                never_left: false,
            };
        }
        let message = if answered {
            "连接被对方中断。".to_string()
        } else {
            format!("无法连接到对方：{}", util::root_cause(&error))
        };
        // Not `is_connect`, and so after the connection was made: whatever broke, the request was on its way.
        NoAnswer {
            said: LanError::Unreachable { message },
            never_left: false,
        }
    }

    /// The record this client checks certificates against. The tests look at it.
    #[cfg(test)]
    pub(crate) fn pins(&self) -> &Pins {
        &self.pins
    }

    /// How many bytes of answers were read off connections, whole. The tests
    /// look at it.
    #[cfg(test)]
    pub(crate) fn consumed(&self) -> usize {
        self.consumed.load(std::sync::atomic::Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::super::address::assert_lan_url;
    use super::super::pins::MAX_PINS;
    use super::super::testing::{self, Scripted};
    use super::*;
    use serde_json::json;

    /// An answer from the instance asked for.
    const FROM_BOB: &str = r#"{"from":"bob","ok":true}"#;
    const PROFILE: &str = "/api/online-groups/profile";
    const SNAPSHOT: &str = "/api/online-groups/snapshot";

    /// The environment is the whole process's: one test at a time says
    /// anything in it.
    static ENVIRONMENT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// An identity made now, for an instance called `id`.
    fn who(id: &str) -> TlsIdentity {
        TlsIdentity::make(id, Utc::now()).expect("an identity")
    }

    /// A record kept in memory, with nobody in it but `me`.
    fn record(me: &TlsIdentity) -> Arc<Pins> {
        Arc::new(Pins::open(None, me.instance_id(), me.fingerprint()).expect("a record"))
    }

    /// Where `server` is reached.
    fn at(server: &Scripted) -> LanUrl {
        assert_lan_url(&server.url()).expect("the loopback is somewhere an instance may be")
    }

    /// The channel's client for the requests of `me` to `peer_id`.
    fn client(me: &TlsIdentity, pins: Arc<Pins>, peer_id: &str) -> PeerClient {
        PeerClient::new(me, pins, peer_id).expect("a client")
    }

    /// A `GET` for `path`, answered in [`testing::SOON`] or not at all.
    async fn get(bob: &PeerClient, target: &LanUrl, path: &str) -> Result<PeerResponse, LanError> {
        said(bob.send(target, Method::GET, path, None, None, testing::SOON)).await
    }

    /// What to say of a request that got no answer, for a test that has no
    /// other address to try and cares for the words alone.
    async fn said(
        answer: impl std::future::Future<Output = Result<PeerResponse, NoAnswer>>,
    ) -> Result<PeerResponse, LanError> {
        answer.await.map_err(NoAnswer::into)
    }

    /// The refusal of an answer too large for its path.
    fn too_large() -> LanError {
        LanError::Internal {
            message: TOO_LARGE_ANSWER.to_string(),
        }
    }

    /// An HTTP reply: `status`, `headers` each on its own line, and `body` by its length. The connection is closed after it.
    fn reply(status: u16, headers: &[&str], body: &str) -> String {
        format!(
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{}\r\n{body}",
            body.len(),
            headers.join("")
        )
    }

    /// The head of a reply in chunks, with nothing said of how long the body is.
    const CHUNKED: &str =
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";

    /// A JSON document of exactly `bytes`: one long text, and nothing else. `bytes` has to be at least 20.
    fn document_of_len(bytes: usize) -> String {
        assert!(bytes >= 20, "{bytes}");
        let text = "x".repeat(bytes - 11);
        let document = format!(r#"{{"blob":"{text}"}}"#);
        assert_eq!(document.len(), bytes);
        document
    }

    #[tokio::test]
    async fn an_impostor_naming_another_instance_is_refused_before_a_byte_of_the_request_leaves() {
        let me = who("alice");
        let impostor = Scripted::answering(
            &who("mallory"),
            reply(200, &[], r#"{"impostor":"it worked"}"#),
        )
        .await;
        let target = at(&impostor);
        let bob = client(&me, record(&me), "bob");

        let failure = said(bob.send(
            &target,
            Method::POST,
            "/api/online-groups/join",
            Some("s3cr3t"),
            Some(&json!({"group": "g1"})),
            testing::SOON,
        ))
        .await
        .expect_err("the impostor was sent to");

        assert_eq!(
            failure,
            LanError::Untrusted {
                message: "对方自称“mallory”，而不是要连接的“bob”，已拒绝连接。".to_string()
            }
        );
        // Not one byte of the request reached it. The certificate is judged inside the handshake, and nothing is said on a connection before its handshake is done: that is the TLS library's doing, and not a matter of timing here.
        assert_eq!(impostor.received(), 0, "the impostor was sent HTTP");
        // Neither instance was recorded: a certificate that names somebody else is nobody's first sight.
        assert!(!bob.pins().is_pinned("mallory"));
        assert!(!bob.pins().is_pinned("bob"));
    }

    #[tokio::test]
    async fn a_certificate_other_than_the_one_recorded_is_refused_before_a_byte_of_the_request_leaves(
    ) {
        let me = who("alice");
        let recorded = who("bob");
        let pins = record(&me);
        assert_eq!(pins.pin("bob", recorded.fingerprint(), ""), Verdict::First);
        // The name is right and the certificate is well made: it is just not the one bob was first seen with.
        let impostor = Scripted::answering(&who("bob"), reply(200, &[], FROM_BOB)).await;
        let target = at(&impostor);
        let bob = client(&me, pins.clone(), "bob");

        let failure = get(&bob, &target, PROFILE)
            .await
            .expect_err("the other certificate was taken");

        assert_eq!(
            failure,
            LanError::Untrusted {
                message: "对方自称“bob”，但证书和之前记录的不一致，已拒绝连接。".to_string()
            }
        );
        assert_eq!(impostor.received(), 0, "the impostor was sent HTTP");
        assert_eq!(impostor.asked().len(), 0);
        // The record is as it was.
        assert_eq!(
            pins.fingerprint_of("bob").as_deref(),
            Some(recorded.fingerprint())
        );
    }

    /// A record in a file of its own, already full of instances known for
    /// longer than a device stays new, so that nobody in it gives way for a
    /// newcomer. `me` is in it, and so is every one of `known`.
    fn full_record(
        me: &TlsIdentity,
        tag: &str,
        known: &[&TlsIdentity],
    ) -> (testing::Scratch, Arc<Pins>) {
        let scratch = testing::Scratch::new(tag);
        let path = scratch.path().join(super::super::pins::PINS_FILE);
        let long_ago = (Utc::now() - chrono::TimeDelta::days(3))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut peers = known
            .iter()
            .map(|identity| {
                (
                    identity.instance_id().to_string(),
                    json!({ "fingerprint": identity.fingerprint(), "firstSeenAt": long_ago }),
                )
            })
            .collect::<serde_json::Map<String, Value>>();
        for n in 0..MAX_PINS - 1 - known.len() {
            peers.insert(
                format!("old-{n:04}"),
                json!({ "fingerprint": format!("{n:064x}"), "firstSeenAt": long_ago }),
            );
        }
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({ "version": 1, "peers": peers })).expect("JSON"),
        )
        .expect("the record");
        let pins = Pins::open(Some(path), me.instance_id(), me.fingerprint()).expect("a record");
        (scratch, Arc::new(pins))
    }

    #[tokio::test]
    async fn a_first_sight_that_cannot_be_recorded_is_refused_before_a_byte_of_the_request_leaves()
    {
        let me = who("alice");
        let carol = who("carol");
        let (_directory, pins) = full_record(&me, "client-full", &[&carol]);
        assert!(pins.is_full());
        let bob = who("bob");
        let server = Scripted::answering(&bob, reply(200, &[], FROM_BOB)).await;
        let target = at(&server);
        let to_bob = client(&me, pins.clone(), "bob");

        // The certificate is well made and names the instance asked for. It is just the first sight of it, and there is nowhere to write that down: so it is not taken.
        let failure = get(&to_bob, &target, PROFILE)
            .await
            .expect_err("taken for met");
        assert_eq!(
            failure,
            LanError::Untrusted {
                message: "对方自称“bob”，是第一次见到；但本机的固定记录已满，腾不出位置记下它，已拒绝连接。"
                    .to_string()
            }
        );
        assert_eq!(server.received(), 0, "HTTP was sent to it");
        assert!(server.asked().is_empty());
        assert!(!pins.is_pinned("bob"));
        assert_eq!(pins.len(), MAX_PINS);

        // The second time is no nearer to being taken than the first.
        assert_eq!(get(&to_bob, &target, PROFILE).await, Err(failure));
        assert!(!pins.is_pinned("bob"));

        // Whoever is recorded gets in all the same, on that record.
        let hers = Scripted::answering(&carol, reply(200, &[], r#"{"from":"carol"}"#)).await;
        let to_carol = client(&me, pins.clone(), "carol");
        let answer = get(&to_carol, &at(&hers), PROFILE)
            .await
            .expect("carol is known");
        assert_eq!(answer.status, 200);
        assert_eq!(hers.asked().len(), 1, "HTTP was not sent to carol");
    }

    #[tokio::test]
    async fn a_certificate_out_of_its_time_is_refused_before_a_byte_of_the_request_leaves() {
        let me = who("alice");
        let now = Utc::now();
        let said: [(&str, DateTime<Utc>); 2] = [
            ("long expired", now - chrono::Duration::days(4000)),
            ("not yet in force", now + chrono::Duration::days(3)),
        ];
        for (said, made) in said {
            let out_of_time = TlsIdentity::make("bob", made).expect("an identity");
            let server = Scripted::answering(&out_of_time, reply(200, &[], FROM_BOB)).await;
            let bob = client(&me, record(&me), "bob");

            let failure = get(&bob, &at(&server), PROFILE).await.expect_err(said);

            assert_eq!(
                failure,
                LanError::Untrusted {
                    message: "对方的实例证书无效，已拒绝连接。".to_string()
                },
                "{said}"
            );
            assert_eq!(server.received(), 0, "{said}: HTTP was sent to it");
            assert!(
                !bob.pins().is_pinned("bob"),
                "{said}: an out-of-time certificate was recorded"
            );
        }
    }

    #[tokio::test]
    async fn an_answer_comes_back_as_its_status_and_its_json() {
        let me = who("alice");
        let bobs = who("bob");
        let server = Scripted::answering(&bobs, reply(200, &[], FROM_BOB)).await;
        let target = at(&server);
        let pins = record(&me);
        let bob = client(&me, pins.clone(), "bob");

        let answer = bob
            .send(
                &target,
                Method::POST,
                "/api/online-groups/join?group=g1",
                Some("s3cr3t=tok"),
                Some(&json!({"group": "g1", "members": ["alice"]})),
                testing::SOON,
            )
            .await
            .expect("an answer");
        assert_eq!(
            answer,
            PeerResponse {
                status: 200,
                body: json!({"from": "bob", "ok": true})
            }
        );

        // What went out: the method, the path with its query, JSON in and out, and the token as a bearer header.
        let request = server
            .asked()
            .pop()
            .expect("the request was heard")
            .to_ascii_lowercase();
        assert!(
            request.starts_with("post /api/online-groups/join?group=g1 http/1.1\r\n"),
            "{request}"
        );
        for line in [
            "\r\nhost: 127.0.0.1:PORT\r\n",
            "\r\nauthorization: bearer s3cr3t=tok\r\n",
            "\r\naccept: application/json\r\n",
            "\r\ncontent-type: application/json\r\n",
            "\r\ncontent-length: 34\r\n",
        ] {
            let line = line.replace("PORT", &server.address.port().to_string());
            assert!(request.contains(&line), "{line:?} was not sent: {request}");
        }
        assert!(
            request.ends_with(r#"{"group":"g1","members":["alice"]}"#),
            "{request}"
        );

        // Recorded from the handshake at which it proved itself, and nowhere before: with where it answered.
        assert_eq!(
            pins.fingerprint_of("bob").as_deref(),
            Some(server.fingerprint().as_str())
        );
        assert_eq!(
            pins.base_url_of("bob").as_deref(),
            Some(target.origin().as_str())
        );

        // An empty one is no token: nothing is sent for it.
        let answer = bob
            .send(&target, Method::GET, PROFILE, Some(""), None, testing::SOON)
            .await
            .expect("an answer");
        assert_eq!(answer.status, 200);
        let request = server
            .asked()
            .pop()
            .expect("the request was heard")
            .to_ascii_lowercase();
        assert!(!request.contains("authorization"), "{request}");

        // No token: no `Authorization` at all. No body: nothing says there is one.
        let answer = get(&bob, &target, PROFILE).await.expect("an answer");
        assert_eq!(answer.status, 200);
        let request = server
            .asked()
            .pop()
            .expect("the request was heard")
            .to_ascii_lowercase();
        assert!(
            request.starts_with("get /api/online-groups/profile http/1.1\r\n"),
            "{request}"
        );
        assert!(!request.contains("authorization"), "{request}");
        assert!(!request.contains("content-type"), "{request}");

        // A status that is not a success is the caller's to make sense of, and comes back as it is. A body that is not JSON leaves it the status alone.
        let refusing =
            Scripted::answering(&bobs, reply(404, &[], r#"{"error":"没有这个群。"}"#)).await;
        let answer = get(&bob, &at(&refusing), "/api/online-groups/groups/g1")
            .await
            .expect("a refusal is an answer");
        assert_eq!(
            answer,
            PeerResponse {
                status: 404,
                body: json!({"error": "没有这个群。"})
            }
        );
        let babble =
            Scripted::answering(&bobs, "HTTP/1.1 502 X\r\nContent-Length: 3\r\n\r\nbad").await;
        let answer = get(&bob, &at(&babble), SNAPSHOT)
            .await
            .expect("an answer all the same");
        assert_eq!(
            answer,
            PeerResponse {
                status: 502,
                body: Value::Null
            }
        );

        // The record says where it answered last, of everywhere it was asked: that is where a request goes when it is not announcing itself.
        assert_eq!(
            pins.fingerprint_of("bob").as_deref(),
            Some(server.fingerprint().as_str())
        );
        assert_eq!(
            pins.base_url_of("bob").as_deref(),
            Some(at(&babble).origin().as_str())
        );
    }

    #[tokio::test]
    async fn a_token_a_header_cannot_carry_is_not_sent_at_all() {
        let me = who("alice");
        let server = Scripted::answering(&who("bob"), reply(200, &[], FROM_BOB)).await;
        let target = at(&server);
        let bob = client(&me, record(&me), "bob");

        // A line break, which is how another header is made; a character a header has no room for.
        for token in [
            "two\r\nlines",
            "x-injected: 1\r\n\r\nGET /elsewhere",
            "令牌",
            "a\u{7f}b",
        ] {
            let failure = said(bob.send(
                &target,
                Method::GET,
                PROFILE,
                Some(token),
                None,
                testing::SOON,
            ))
            .await
            .expect_err(token);
            assert_eq!(
                failure,
                LanError::Internal {
                    message: "访问令牌里有无法放进请求头的字符。".to_string()
                },
                "{token:?}"
            );
        }
        // Better not sent than sent as something else: the connection is not so much as made.
        assert_eq!(server.received(), 0);
    }

    #[test]
    fn a_connection_never_takes_as_long_as_its_request() {
        // With the time to spare, as long as a connection ever may...
        assert_eq!(connect_time(DEFAULT_TIMEOUT), CONNECT_TIMEOUT);
        assert_eq!(
            connect_time(CONNECT_TIMEOUT + testing::SOON),
            CONNECT_TIMEOUT
        );
        // ... and without it, three quarters of the request: enough for a handshake on a LAN, and out of the request's time with a quarter to spare.
        for (timeout, quarter) in [(5_000, 3_750), (1_000, 750), (600, 450)] {
            let allowed = connect_time(Duration::from_millis(timeout));
            assert!(
                Duration::from_millis(quarter) <= allowed
                    && allowed <= Duration::from_millis(quarter + 1),
                "{timeout} ms allows {allowed:?} for the connection"
            );
        }
        for millis in [1, 100, 4_000, 5_000, 8_000, 60_000] {
            let timeout = Duration::from_millis(millis);
            assert!(connect_time(timeout) < timeout, "{timeout:?}");
        }
    }

    #[tokio::test]
    async fn a_connection_that_is_not_made_in_time_is_given_up_on_before_the_request_leaves() {
        let me = who("alice");
        // Takes the connection and never says a word: the handshake is never answered.
        let silent = testing::silent_port().await;
        let target =
            assert_lan_url(&silent.url()).expect("the loopback is somewhere an instance may be");
        let bob = client(&me, record(&me), "bob");
        let connecting_too_long = || LanError::Unreachable {
            message: CONNECT_TIMED_OUT.to_string(),
        };

        // However long the request has: its connection gets [`connect_time`] of it, and no more.
        for timeout in [Duration::from_millis(600), DEFAULT_TIMEOUT] {
            let before = silent.connections();
            let began = Instant::now();
            let failure = bob
                .send(&target, Method::GET, PROFILE, None, None, timeout)
                .await
                .expect_err("nothing answered");
            let took = began.elapsed();

            assert_eq!(failure.said, connecting_too_long(), "{timeout:?}");
            // Known to have stayed here: only the connection was being made when its time ran out.
            assert!(failure.never_left, "{timeout:?}");
            let allowed = connect_time(timeout);
            assert!(
                allowed <= took && took < allowed + Duration::from_secs(2),
                "{timeout:?}: gave up on the connection after {took:?}, {allowed:?} being what it was allowed"
            );
            assert_eq!(silent.connections(), before + 1, "asked once");
        }
        silent.stop().await;
    }

    #[tokio::test]
    async fn a_request_that_was_sent_and_waited_for_is_a_timeout_that_may_have_been_carried_out() {
        let me = who("alice");
        let bobs = who("bob");
        // Finishes the handshake, is handed the request, and never answers it: a service that is stuck.
        let deaf = Scripted::deaf(&bobs).await;
        let target = at(&deaf);
        let bob = client(&me, record(&me), "bob");
        let time = Duration::from_millis(800);

        let began = Instant::now();
        let failure = bob
            .send(&target, Method::GET, PROFILE, None, None, time)
            .await
            .expect_err("never answered");

        // The request's whole time, and the usual thing said of it. Not known to have stayed here, and so not a request to send anywhere else: the other side was handed it.
        assert_eq!(failure.said, LanError::Timeout);
        assert!(!failure.never_left);
        assert!(
            began.elapsed() >= time,
            "gave up after {:?}",
            began.elapsed()
        );
        deaf.settled_at(1).await;
        assert_eq!(deaf.asked().len(), 1, "the request was not had");
        assert!(deaf.received() > 0);

        // Whoever is recorded all the same gets in afterwards, on a connection of its own: nothing of the stuck answering is kept.
        let hers = Scripted::answering(&who("carol"), reply(200, &[], r#"{"from":"carol"}"#)).await;
        let to_carol = client(&me, record(&me), "carol");
        assert_eq!(
            get(&to_carol, &at(&hers), PROFILE)
                .await
                .expect("carol answered")
                .status,
            200
        );
    }

    #[tokio::test]
    async fn a_port_that_refuses_or_breaks_off_the_handshake_is_unreachable() {
        let me = who("alice");
        let bob = client(&me, record(&me), "bob");
        let unreachable = |failure: &LanError| matches!(failure, LanError::Unreachable { message } if message.starts_with("无法连接到对方："));

        // Nothing listening.
        let nowhere = assert_lan_url(&testing::url_of(testing::refused_address()))
            .expect("the loopback is somewhere an instance may be");
        let failure = get(&bob, &nowhere, PROFILE)
            .await
            .expect_err("something answered");
        assert!(unreachable(&failure), "{failure:?}");

        // A port that takes the connection and lets go of it at once: the handshake is broken off. Not a refusal of anybody's certificate, and not a timeout.
        let broken_off = testing::tripwire().await;
        let target = assert_lan_url(&broken_off.url())
            .expect("the loopback is somewhere an instance may be");
        let failure = get(&bob, &target, PROFILE)
            .await
            .expect_err("something answered");
        assert!(unreachable(&failure), "{failure:?}");
        assert_eq!(broken_off.count(), 1);
    }

    #[tokio::test]
    async fn a_redirect_is_not_followed() {
        let me = who("alice");
        // Where the redirect would lead, counting whoever comes.
        let elsewhere = testing::tripwire().await;
        let location = format!("Location: {}/elsewhere\r\n", elsewhere.url());
        let server = Scripted::answering(
            &who("bob"),
            reply(302, &[&location], r#"{"error":"moved"}"#),
        )
        .await;
        let bob = client(&me, record(&me), "bob");

        // The redirect itself is the answer, as it came.
        let answer = get(&bob, &at(&server), PROFILE)
            .await
            .expect("the redirect is an answer");
        assert_eq!(
            answer,
            PeerResponse {
                status: 302,
                body: json!({"error": "moved"})
            }
        );
        // Not followed: not now, and not a moment from now.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(elsewhere.count(), 0, "the redirect was followed");
        assert_eq!(server.asked().len(), 1);
    }

    #[tokio::test]
    async fn a_proxy_in_the_environment_is_not_used() {
        let _one_at_a_time = ENVIRONMENT.lock().await;
        let proxy = testing::tripwire().await;
        // Taken away again at the end, however this test ends.
        struct Set;
        impl Drop for Set {
            fn drop(&mut self) {
                std::env::remove_var("HTTPS_PROXY");
            }
        }
        let _set = Set;
        std::env::set_var(
            "HTTPS_PROXY",
            format!("http://127.0.0.1:{}", proxy.address.port()),
        );

        // The client is made with the proxy in the environment, as one is on a machine that has a proxy.
        let me = who("alice");
        let server = Scripted::answering(&who("bob"), reply(200, &[], FROM_BOB)).await;
        let bob = client(&me, record(&me), "bob");
        let answer = get(&bob, &at(&server), PROFILE)
            .await
            .expect("reached without the proxy");
        assert_eq!(answer.status, 200);
        // A moment, for a connection to the proxy to be made if one were going to be.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(proxy.count(), 0, "the proxy was connected to");
    }

    #[test]
    fn the_limit_on_an_answer_is_set_by_its_path() {
        let kib = 1024;
        // The query is no part of what a request is for, and any profile is one, wherever it is asked for.
        for path in [
            PROFILE,
            "/api/online-groups/profile?instance=alice",
            "/x/profile",
            "/profile",
        ] {
            assert_eq!(answer_limit(path), 256 * kib, "{path}");
        }
        for path in [
            SNAPSHOT,
            "/api/online-groups/attachments/a?page=2",
            "/",
            "/api/online-groups/profiles",
            "profile",
            "",
        ] {
            assert_eq!(answer_limit(path), 8 * 1024 * kib, "{path}");
        }
    }

    #[test]
    fn a_maximum_file_has_room_for_base64_and_metadata() {
        assert!(answer_limit("/api/online-groups/g/files/f") > 6 * 1024 * 1024 / 3 * 4);
        assert_eq!(answer_limit("/api/online-groups/g/snapshot"), ANSWER_LIMIT);
        assert_eq!(
            answer_limit("/api/online-groups/g/snapshot?file=/files/f"),
            ANSWER_LIMIT
        );
    }

    #[tokio::test]
    async fn an_answer_said_too_large_is_refused_without_being_read() {
        let me = who("alice");
        for (path, limit) in [(SNAPSHOT, ANSWER_LIMIT), (PROFILE, PROFILE_LIMIT)] {
            let bob = client(&me, record(&me), "bob");
            // The body is promised and never comes: the headers alone are enough to refuse by.
            let server = Scripted::answering(&who("bob"), format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", limit + 1)).await;
            let target = at(&server);

            let began = Instant::now();
            let failure = get(&bob, &target, path).await.expect_err(path);

            assert_eq!(failure, too_large(), "{path}");
            // Without waiting for the request's time, and without a byte of the body.
            assert!(
                began.elapsed() < Duration::from_secs(5),
                "{path}: waited for {:?}",
                began.elapsed()
            );
            assert_eq!(bob.consumed(), 0, "{path}: part of the body was read");
        }
    }

    #[tokio::test]
    async fn an_answer_that_never_ends_is_cut_off_where_it_passes_the_limit() {
        let me = who("alice");
        let kib = 1024;
        for (path, limit) in [(PROFILE, PROFILE_LIMIT), (SNAPSHOT, ANSWER_LIMIT)] {
            let bob = client(&me, record(&me), "bob");
            let server = Scripted::endless(&who("bob"), CHUNKED, 64 * kib).await;
            let target = at(&server);
            // Short, so that a client that went on reading would be shown up by this and not by its memory.
            let time = Duration::from_secs(2);

            testing::held_from_now();
            let before = testing::held_now();
            let began = Instant::now();
            let failure = said(bob.send(&target, Method::GET, path, None, None, time))
                .await
                .expect_err(path);

            assert_eq!(failure, too_large(), "{path}");
            let took = began.elapsed();
            assert!(
                took < time,
                "{path}: the limit was no use and the time ran out"
            );
            // Off the wire: past the limit, and by no more than the piece that went past it.
            let consumed = bob.consumed();
            assert!(
                consumed > limit,
                "{path}: stopped short of the limit, after {consumed} bytes"
            );
            assert!(
                consumed <= limit + 128 * kib,
                "{path}: {consumed} bytes were taken off the wire"
            );
            // And the other side was let go of: it went on saying only as far as two sockets carry.
            server.settled().await;
            let said = server.said();
            assert!(said >= limit, "{path}: {said} bytes were said");
            assert!(
                said <= limit + 8 * 1024 * kib,
                "{path}: the other side was listened to for {said} bytes"
            );
            // What this thread held: the limit and a little around it. Counted by the allocator, on this thread alone.
            let grew = testing::held_most().saturating_sub(before);
            assert!(
                grew <= limit + 1024 * kib,
                "{path}: {grew} bytes were held at the most, the limit being {limit}"
            );
        }
    }

    #[tokio::test]
    async fn an_answer_just_within_its_limit_is_accepted() {
        let me = who("alice");
        for (path, limit) in [
            (SNAPSHOT, ANSWER_LIMIT),
            ("/api/online-groups/profile?instance=bob", PROFILE_LIMIT),
        ] {
            let bob = client(&me, record(&me), "bob");
            let document = document_of_len(limit);
            // The same certificate both times: it is the same instance, saying the same thing in two ways.
            let bobs = who("bob");
            let server = Scripted::answering(&bobs, reply(200, &[], &document)).await;
            let target = at(&server);

            // Said in the headers...
            let answer = tokio::time::timeout(testing::SOON, get(&bob, &target, path))
                .await
                .expect("answered in time")
                .expect("within the limit");

            assert_eq!(answer.status, 200, "{path}");
            assert_eq!(
                answer.body["blob"].as_str().map(str::len),
                Some(limit - 11),
                "{path}"
            );

            // ...and not said, in chunks: as far as it is, and no further than that.
            let mut chunked = String::from(CHUNKED);
            for piece in document.as_bytes().chunks(64 * 1024) {
                chunked.push_str(&format!("{:x}\r\n", piece.len()));
                chunked.push_str(std::str::from_utf8(piece).expect("the document is text"));
                chunked.push_str("\r\n");
            }
            chunked.push_str("0\r\n\r\n");
            let server = Scripted::answering(&bobs, chunked).await;
            let target = at(&server);
            let answer = tokio::time::timeout(testing::SOON, get(&bob, &target, path))
                .await
                .expect("answered in time")
                .expect("within the limit");

            assert_eq!(answer.status, 200, "{path}, in chunks");
            assert_eq!(
                answer.body["blob"].as_str().map(str::len),
                Some(limit - 11),
                "{path}, in chunks"
            );
        }
    }
}
