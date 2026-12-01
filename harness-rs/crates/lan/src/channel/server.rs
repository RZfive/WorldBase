//! This instance's end of the channel: the server that the other instances
//! send their requests to.
//!
//! Every connection is TLS with a certificate at both ends, and the
//! certificate on the connection is the only thing a request is attributed
//! to. There is no token, header or address on this server by which a request
//! could say who sent it.
//!
//! The certificate is not judged at the handshake. A client that presents
//! none, or one that is not accepted, is answered with a 401 per request
//! instead: refused at the handshake, that side would only see a connection
//! failure with no reason attached. Judged per request also means judged
//! again for every request, so a certificate that has stopped holding, or
//! that the instance it names is no longer recorded by, is refused on the
//! very connection it was accepted on.
//!
//! Nothing here waits for long. A connection gets so long to prove itself,
//! so long to say what it wants and so long to say all of it, and so long to
//! be answered; and there are only so many at a time, so many from one
//! address and so many without a certificate: a port anybody on the LAN can
//! reach is not left holding connections for whoever opens them.
//!
//! A client that has said all it came to say and closed its writing side is
//! answered all the same, and the connection ends with the answer.

use std::collections::HashMap;
use std::convert::Infallible;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use chrono::Utc;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{HeaderValue, AUTHORIZATION, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode, Uri};
use hyper_util::rt::{TokioIo, TokioTimer};
use rustls::crypto::WebPkiSupportedAlgorithms;
use rustls::pki_types::{CertificateDer, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, ServerConfig, SignatureScheme};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::{JoinHandle, JoinSet};
use tokio_rustls::server::TlsStream;
use tokio_rustls::TlsAcceptor;

use super::api::{safety_code, PeerHandler, PeerRequest, PeerResponse};
use super::identity::{self, LanCertificate, TlsIdentity};
use super::pins::{Pins, Verdict};
use super::service::{FULL_RECORD, NO_CERTIFICATE, REPLACED_CERTIFICATE, UNCHECKABLE_CERTIFICATE};
use super::util;

/// Everything this server answers is under this path.
const ONLINE_GROUPS: &str = "/api/online-groups";

/// The most request body that is read.
const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
/// How much is read off a connection at a time. Small, so that a body that is
/// not going to be read anyway is not pulled in by the buffer-full.
const MAX_BUFFER_BYTES: usize = 64 * 1024;
/// How long stopping waits for every connection to be let go of.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// How long the online-group service may take over one request.
///
/// A handling waits on other instances, each for a time of its own. The
/// longest that goes on is a decider's taking in a request to join an open
/// group: a copy passed to every other decider at once, then an invitation
/// credential fetched and an invitation sent to the requester, one after the
/// other. Three waits, each to an instance that may have to be reached at up
/// to three addresses: at most eighteen, ten and eighteen seconds. That is
/// under fifty seconds, and this leaves a third over it. A handling still
/// going after it is not slow, it is stuck, and a connection is not held for
/// it.
pub const HANDLER_TIMEOUT: Duration = Duration::from_secs(60);

/// The most connections one address may have open at a time, handshakes
/// included.
///
/// In ordinary use a device opens a connection for each shared group in a
/// sync, and a dozen can be open at once from one machine; more than one
/// instance may be running on that machine as well. Sixteen leaves room for
/// all of that and none for holding the port: the rest of the
/// [`max_connections`](Limits::max_connections) are for other addresses.
pub const MAX_PER_SOURCE: usize = 16;

/// The most connections at a time that finished their handshake and showed no
/// certificate.
///
/// An instance always shows one, so such a connection is never an instance's.
/// It is answered with a 401 per request and closed with the first, so it
/// costs nothing but the room it takes until it asks. A few are let in to get
/// that answer, and fewer than a machine with several instances needs, so that
/// between them they cannot take the port.
pub const MAX_WITHOUT_CERTIFICATE: usize = 8;

/// How little there is between two sayings in the log about one address.
const SAID_OF_INTERVAL: Duration = Duration::from_secs(60);
/// How little there is between two sayings in the log altogether, from
/// however many addresses: there are addresses enough on a network for a
/// saying per address still to be a flood.
const SAID_OF_SPACING: Duration = Duration::from_secs(1);
/// The most addresses waited a minute for. Past it, what a minute has gone by
/// since is let go of, so that a connection from every address there is makes
/// no table as long as that.
const SAID_OF_ADDRESSES: usize = 1024;

const TOO_MANY: &str = "too many connections are held already";
const TOO_MANY_FROM_ONE: &str = "too many connections are held from this address already";
const TOO_MANY_BARE: &str = "too many connections that show no certificate are held already";
const TOO_LATE: &str = "对方没能及时处理这个请求。";

/// What a connection may take, and how many there may be.
///
/// The defaults are for a LAN: a handshake that has not finished in ten
/// seconds is whatever is on the other end not being an instance, and a
/// request that is not all there in a minute will never be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// From a connection being accepted to its handshake being done.
    pub handshake_timeout: Duration,
    /// From the end of the last request on a connection to the next one's
    /// head being all there.
    pub header_timeout: Duration,
    /// From a request's head being read to its body being read whole.
    pub request_timeout: Duration,
    /// From a request being whole to the online-group service having answered
    /// it. [`HANDLER_TIMEOUT`] unless a test says otherwise.
    pub handler_timeout: Duration,
    /// Connections at a time, handshakes included. One more than that is
    /// closed as it is accepted.
    pub max_connections: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            handshake_timeout: Duration::from_secs(10),
            header_timeout: Duration::from_secs(20),
            request_timeout: Duration::from_secs(60),
            handler_timeout: HANDLER_TIMEOUT,
            max_connections: 64,
        }
    }
}

/// Who holds the connections, and the saying in the log of who was let go of
/// for it.
///
/// Shared by the listener, which gives places out, and by every connection,
/// which gives its own back.
#[derive(Debug, Default)]
struct Admission {
    held: Mutex<Held>,
    said_of: Mutex<SaidOf>,
}

/// The connections held.
#[derive(Debug, Default)]
struct Held {
    by_source: HashMap<IpAddr, usize>,
    /// Of those, the ones that finished their handshake without a
    /// certificate.
    bare: usize,
}

/// What has been said in the log of connections let go of, and when.
#[derive(Debug, Default)]
struct SaidOf {
    by_source: HashMap<IpAddr, Instant>,
    /// When one was last said of, whichever address it came from.
    last: Option<Instant>,
}

impl Admission {
    /// A connection's place among those held, for a connection from `source`
    /// when `total` are held of `max_total`. `None` when there is none, which
    /// is said of in the log if it is time.
    fn place(self: &Arc<Self>, source: IpAddr, total: usize, max_total: usize) -> Option<Place> {
        let why = {
            let mut held = util::lock(&self.held);
            if total >= max_total {
                Some(TOO_MANY)
            } else {
                let count = held.by_source.entry(source).or_insert(0);
                if *count >= MAX_PER_SOURCE {
                    Some(TOO_MANY_FROM_ONE)
                } else {
                    *count += 1;
                    None
                }
            }
        };
        match why {
            Some(why) => {
                self.let_go(source, why);
                None
            }
            None => Some(Place {
                admission: self.clone(),
                source,
                bare: false,
            }),
        }
    }

    /// `place` again, counted among the connections that showed no
    /// certificate, when there is room among them. `None` when there is not:
    /// the place is given back with it, and the connection goes too.
    fn without_certificate(self: &Arc<Self>, mut place: Place) -> Option<Place> {
        let full = {
            // Asked and counted under one hold of the count, or two connections arriving together would both find room for one.
            let mut held = util::lock(&self.held);
            if held.bare >= MAX_WITHOUT_CERTIFICATE {
                true
            } else {
                held.bare += 1;
                false
            }
        };
        if full {
            self.let_go(place.source, TOO_MANY_BARE);
            return None;
        }
        place.bare = true;
        Some(place)
    }

    /// Said of in the log, if it is time, that a connection from `source` was
    /// let go of, and why.
    fn let_go(&self, source: IpAddr, why: &'static str) {
        if !self.due(source, Instant::now()) {
            return;
        }
        tracing::warn!(
            %source,
            "a connection to the channel is not held: {why}"
        );
    }

    /// Whether what happened to a connection from `source` is to be said of,
    /// as of `now`: at most once a minute from an address, and at most once a
    /// [`SAID_OF_SPACING`] altogether. Whoever is let go of can come back as
    /// often as they like, for nothing, and each connection let go of is one
    /// thing that happened: said of each time, a flood would be a flood of
    /// lines too.
    fn due(&self, source: IpAddr, now: Instant) -> bool {
        let since = |at: Instant| now.duration_since(at);
        let mut said = util::lock(&self.said_of);
        if said.last.is_some_and(|at| since(at) < SAID_OF_SPACING) {
            return false;
        }
        if said
            .by_source
            .get(&source)
            .is_some_and(|at| since(*at) < SAID_OF_INTERVAL)
        {
            return false;
        }
        if said.by_source.len() >= SAID_OF_ADDRESSES {
            // What a minute has gone by since no longer keeps an address
            // waiting, and a minute holds no more than a minute of sayings.
            said.by_source.retain(|_, at| since(*at) < SAID_OF_INTERVAL);
        }
        said.by_source.insert(source, now);
        said.last = Some(now);
        true
    }
}

/// A connection's place among those held. Taken when the connection is
/// accepted and given back when this is dropped, however the connection ends:
/// by being answered, by being let go of, by a panic in what serves it, or by
/// the server stopping.
struct Place {
    admission: Arc<Admission>,
    source: IpAddr,
    /// Whether it is counted among the connections that show no certificate.
    bare: bool,
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut held = util::lock(&self.admission.held);
        if self.bare {
            held.bare = held.bare.saturating_sub(1);
        }
        if let Some(count) = held.by_source.get_mut(&self.source) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                // An address with nothing held is not kept, or every address ever seen would be.
                held.by_source.remove(&self.source);
            }
        }
    }
}

/// What every connection needs, and what outlives them all.
pub struct Shared {
    /// The record both ends of the channel go by.
    pub pins: Arc<Pins>,
    /// The online-group service, once it has been attached. Until then a
    /// request is answered 503, not left waiting. Shared with the channel
    /// rather than with one run of it, so that the service is still attached
    /// after a restart.
    pub handler: Arc<RwLock<Option<PeerHandler>>>,
}

/// The listening end of the channel.
///
/// It is stopped by [`stop`](Server::stop). Dropped without that, it still
/// stops, only nobody waits for it to have.
pub struct Server {
    local_addr: SocketAddr,
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl Server {
    /// Listen on `bind:port`, proving this instance with `identity`, and
    /// holding connections to `limits`. `Err` is why the port could not be
    /// had; nothing is listening then.
    pub async fn listen(
        bind: IpAddr,
        port: u16,
        identity: &TlsIdentity,
        shared: Arc<Shared>,
        limits: Limits,
    ) -> anyhow::Result<Self> {
        let listener = TcpListener::bind(SocketAddr::new(bind, port)).await?;
        let local_addr = listener.local_addr()?;
        let tls = Arc::new(config(identity)?);
        let (shutdown, stopped) = watch::channel(false);
        let task = tokio::spawn(supervise(listener, tls, shared, limits, stopped));
        Ok(Self {
            local_addr,
            shutdown,
            task,
        })
    }

    /// Where the others reach this instance.
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Close the listener and every connection on it. The port has been let go
    /// of by the time this returns.
    pub async fn stop(self) {
        // Told twice over: by the message, and by the sender going away should this be dropped without one.
        let _ = self.shutdown.send(true);
        drop(self.shutdown);
        let mut task = self.task;
        if tokio::time::timeout(STOP_TIMEOUT, &mut task).await.is_err() {
            // Not left running behind a channel that has said it stopped.
            task.abort();
            tracing::warn!("the channel's listener did not stop in time");
        }
    }
}

/// The TLS configuration of this end: TLS 1.2 and 1.3, `http/1.1`, this
/// instance's certificate, and a request for the other side's.
pub(crate) fn config(identity: &TlsIdentity) -> anyhow::Result<ServerConfig> {
    let (certificate, private_key) = identity.tls_pair();
    let mut config = ServerConfig::builder_with_provider(super::provider())
        .with_safe_default_protocol_versions()?
        .with_client_cert_verifier(Arc::new(AnyClientCert {
            algorithms: super::provider().signature_verification_algorithms,
        }))
        .with_single_cert(certificate, private_key)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    // No session is kept and no ticket is sent, so nothing of a handshake is
    // ever carried over to a later connection. Every connection is a whole
    // handshake of its own: the certificate read off it is the one proved on
    // it, and there is no such thing here as a session resumed from a time
    // when a certificate was still the one recorded.
    config.session_storage = Arc::new(rustls::server::NoServerSessionStorage {});
    config.ticketer = Arc::new(NoTickets);
    config.send_tls13_tickets = 0;
    Ok(config)
}

/// A ticketer that makes no tickets. rustls has none of its own to hand out
/// any more, and this is the same thing: `enabled` says no, and so it is
/// never asked for one.
#[derive(Debug)]
struct NoTickets;

impl rustls::server::ProducesTickets for NoTickets {
    fn enabled(&self) -> bool {
        false
    }

    fn lifetime(&self) -> u32 {
        0
    }

    fn encrypt(&self, _plain: &[u8]) -> Option<Vec<u8>> {
        None
    }

    fn decrypt(&self, _cipher: &[u8]) -> Option<Vec<u8>> {
        None
    }
}

/// Accept connections until told to stop, each on a task of its own.
async fn supervise(
    listener: TcpListener,
    tls: Arc<ServerConfig>,
    shared: Arc<Shared>,
    limits: Limits,
    mut stopped: watch::Receiver<bool>,
) {
    let mut connections = JoinSet::new();
    let admission = Arc::new(Admission::default());
    loop {
        tokio::select! {
            // Also reached when the sender is dropped, which stops the server just the same.
            _ = stopped.changed() => break,
            accepted = listener.accept() => match accepted {
                Ok((stream, from)) => {
                    // What has ended is not held any more, and is not counted as if it were: the limit is on the connections that are open.
                    while connections.try_join_next().is_some() {}
                    // Dropped, and so closed, before it is read: an extra connection is not waited on to find out what it wants. An address is taken as the one it is, so that an IPv4 address coming over IPv6 is not a second one.
                    let place = admission.place(
                        from.ip().to_canonical(),
                        connections.len(),
                        limits.max_connections,
                    );
                    let Some(place) = place else {
                        continue;
                    };
                    let tls = tls.clone();
                    let shared = shared.clone();
                    connections.spawn(serve(stream, tls, shared, limits, place));
                }
                Err(error) => {
                    // Usually a moment of having no file descriptors left. Nothing to do but try again shortly, and nothing to fill the log with.
                    if !matches!(error.kind(), io::ErrorKind::ConnectionAborted | io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock) {
                        tracing::debug!(%error, "the channel's listener could not accept a connection");
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            },
            _ = connections.join_next(), if !connections.is_empty() => {}
        }
    }
    // The listener goes first: that is the port being let go of.
    drop(listener);
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

/// One connection: a TLS handshake, then HTTP/1.1 requests until one of the
/// two sides is done. `place` is its place among those held, given back when
/// this returns.
async fn serve(
    stream: TcpStream,
    tls: Arc<ServerConfig>,
    shared: Arc<Shared>,
    limits: Limits,
    place: Place,
) {
    let _ = stream.set_nodelay(true);
    // Whatever is not TLS, plain HTTP included, is let go of without a word:
    // there is nothing to say to it. The look at the first bytes is what keeps
    // it wordless, since the TLS library on its own answers what it cannot
    // read with an alert.
    // One length of time for the whole of it, the look included.
    let by = tokio::time::Instant::now() + limits.handshake_timeout;
    let stream = match tokio::time::timeout_at(by, peek(stream)).await {
        Ok(Some(stream)) => stream,
        _ => return,
    };
    let stream = match tokio::time::timeout_at(by, TlsAcceptor::from(tls).accept(stream)).await {
        Ok(Ok(stream)) => stream,
        _ => return,
    };
    // Read once per connection: the handshake made this certificate prove it
    // holds its key, and with no resumption it is this connection's own.
    // Whether it holds at the moment is asked again per request, since the
    // clock can move while the connection lives.
    let shown = stream
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|chain| chain.first())
        .map(|der| der.as_ref().to_vec());
    let caller = shown
        .as_deref()
        .and_then(|der| identity::examine(der, Utc::now()).ok());
    // An instance always shows a certificate, so a connection that shows none
    // is never one's. It is let into a pool of its own, and past that pool it
    // is let go of now, before it has said anything: there is nobody to answer.
    let _place = if caller.is_some() {
        place
    } else {
        let admission = place.admission.clone();
        match admission.without_certificate(place) {
            Some(place) => place,
            None => return,
        }
    };
    let certificate_shown = shown.is_some();
    let sealed = Arc::new(AtomicBool::new(false));
    let sealed_on_the_stream = sealed.clone();
    let service = service_fn(move |request: Request<Incoming>| {
        let sealed = sealed.clone();
        let shared = shared.clone();
        let caller = caller.clone();
        async move {
            let deadline = tokio::time::Instant::now() + limits.request_timeout;
            Ok::<_, Infallible>(
                handle(
                    request,
                    caller,
                    certificate_shown,
                    sealed,
                    shared,
                    deadline,
                    limits.handler_timeout,
                )
                .await,
            )
        }
    });
    let io = TokioIo::new(SealedIo {
        inner: stream,
        sealed: sealed_on_the_stream,
    });
    let _ = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(limits.header_timeout)
        .max_buf_size(MAX_BUFFER_BYTES)
        // A client that has said all it came to say may close its writing
        // side and wait for the answer. Held to the default, a request is
        // dropped the moment that close is seen before its answer is
        // written, and whether a whole request is answered at all then
        // depends on timing. With this the answer always goes back, and
        // the connection is closed after it: nothing more can come on it.
        .half_close(true)
        .serve_connection(io, service)
        .await;
}

/// How much of a connection is looked at before the TLS library is given
/// it: the head of its first record.
const RECORD_HEAD: usize = 5;

/// A connection whose first bytes have been looked at, and are all still
/// there for whoever reads it next.
struct Peeked {
    inner: TcpStream,
    head: [u8; RECORD_HEAD],
    /// How much of the head has come in.
    seen: usize,
    /// How much of it has been handed on.
    given: usize,
}

/// Look at the first bytes of a connection. `None` when what came is not the
/// beginning of a TLS handshake, or when the connection ends before there is
/// enough of it to tell: either way there is nothing to say to it.
///
/// Only the record's head is asked for, which is the same whoever is on the
/// other end and whatever version of TLS is spoken: it says what kind of
/// record this is, and that is all this needs to know.
async fn peek(mut stream: TcpStream) -> Option<Peeked> {
    let mut head = [0u8; RECORD_HEAD];
    let mut seen = 0;
    while seen < head.len() {
        let read = stream.read(&mut head[seen..]).await.ok()?;
        // Ended before there was a whole record's head.
        if read == 0 {
            return None;
        }
        seen += read;
    }
    // Content type 20 is a handshake, and major version 3 is TLS of every version.
    let is_tls = head[0] == 0x16 && head[1] == 0x03;
    is_tls.then_some(Peeked {
        inner: stream,
        head,
        seen,
        given: 0,
    })
}

impl AsyncRead for Peeked {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        // The head goes back first, and whole, before anything else is read.
        if this.given < this.seen {
            let rest = &this.head[this.given..this.seen];
            let count = rest.len().min(buf.remaining());
            buf.put_slice(&rest[..count]);
            this.given += count;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for Peeked {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

/// The TLS stream, with a switch that makes it read as finished.
///
/// Set when a request is refused before its body is read. The body's bytes
/// are still coming, and hyper would take them off the stream and throw them
/// away to keep the connection; from here on it reads end-of-stream instead,
/// and not one more byte is taken off the connection for that request.
struct SealedIo {
    inner: TlsStream<Peeked>,
    sealed: Arc<AtomicBool>,
}

impl AsyncRead for SealedIo {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.sealed.load(Ordering::Acquire) {
            // Reading after the end of a stream is success, with nothing read.
            buf.clear();
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.get_mut().inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for SealedIo {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

/// Answer one request. Never fails: whatever happens, the request gets a
/// response, and the order here is the order everything is checked in.
///
/// `certificate_shown` says whether the other side showed a certificate at
/// all, apart from whether `caller` could be read off it.
async fn handle(
    request: Request<Incoming>,
    caller: Option<LanCertificate>,
    certificate_shown: bool,
    sealed: Arc<AtomicBool>,
    shared: Arc<Shared>,
    deadline: tokio::time::Instant,
    handler_timeout: Duration,
) -> Response<Full<Bytes>> {
    // 1. Who sent it is settled first, without the body being so much as
    //    looked at. A certificate seen for the first time is recorded here:
    //    this is the handshake at which it proved it holds its key.
    //    Its safety code goes with its name, and is counted here too: from
    //    the certificate on this connection and from nothing else, so that a
    //    record kept of the request keeps the sender it had whoever the
    //    instance is recorded by afterwards.
    //
    //    A refusal says which thing was the matter, in words for the person at
    //    the other end: it is they who have to do something about it, and to
    //    them this instance is "the other side".
    let mut refusal = if certificate_shown {
        UNCHECKABLE_CERTIFICATE
    } else {
        NO_CERTIFICATE
    };
    let sender = match &caller {
        None => None,
        Some(certificate) => {
            let instance_id = certificate.instance_id();
            // Each is a reason to stop, and the first one found is the one said.
            let verdict = shared.pins.pin(instance_id, certificate.fingerprint(), "");
            if !certificate.valid_now() {
                // Debug and no more: whoever is on the other end can ask for as long as they like, and it costs them nothing.
                tracing::debug!(
                    instance = instance_id,
                    refused = "it does not hold at the moment",
                    "the certificate on a request is refused"
                );
                None
            } else {
                match verdict {
                    Verdict::Same | Verdict::First => Some((
                        instance_id.to_string(),
                        safety_code(certificate.fingerprint()),
                    )),
                    // The record being full is said of once a minute where the record is, and not here a connection.
                    Verdict::NoRoom => {
                        tracing::debug!(
                            instance = instance_id,
                            refused = "the record is full, with nobody in it to give way for it",
                            "the certificate on a request is refused"
                        );
                        refusal = FULL_RECORD;
                        None
                    }
                    Verdict::Other => {
                        tracing::debug!(
                            instance = instance_id,
                            refused = "it is not the certificate its instance is recorded by",
                            "the certificate on a request is refused"
                        );
                        refusal = REPLACED_CERTIFICATE;
                        None
                    }
                }
            }
        }
    };
    let Some((peer_id, sender_safety_code)) = sender else {
        sealed.store(true, Ordering::Release);
        return json(StatusCode::UNAUTHORIZED, &json!({ "error": refusal }), true);
    };
    let (parts, body) = request.into_parts();

    // 2. The two methods the online-group service has.
    let method = if parts.method == hyper::Method::GET {
        "GET"
    } else if parts.method == hyper::Method::POST {
        "POST"
    } else {
        return method_not_allowed();
    };

    // 3. Nothing else is served here. The query is no part of where a request goes.
    let path = request_path(&parts.uri);
    let route = path
        .split_once('?')
        .map_or(path.as_str(), |(route, _)| route);
    if route != ONLINE_GROUPS && !route.starts_with(&format!("{ONLINE_GROUPS}/")) {
        return json(
            StatusCode::NOT_FOUND,
            &json!({ "error": "没有这个接口。" }),
            false,
        );
    }

    // 4. Before the online-group service attaches, there is nobody to answer.
    let handler = match util::read(shared.handler.as_ref()).clone() {
        Some(handler) => handler,
        None => {
            return json(
                StatusCode::SERVICE_UNAVAILABLE,
                &json!({ "error": "在线群组服务尚未就绪。" }),
                false,
            )
        }
    };

    // 5. The body of a POST, as JSON. Said in the headers to be more than is
    //    read, and so not read at all: the word of the headers is enough to
    //    refuse by, and one that says less than it sends is stopped where what
    //    has come passes the limit.
    let parsed = if method == "POST" {
        if says_too_large(&parts.headers) {
            sealed.store(true, Ordering::Release);
            return BodyProblem::TooLarge.into_response();
        }
        match read_json(body, deadline).await {
            Ok(parsed) => Some(parsed),
            Err(problem) => {
                if problem.leaves_the_rest() {
                    // More of the body is still coming, and none of it is wanted.
                    sealed.store(true, Ordering::Release);
                }
                return problem.into_response();
            }
        }
    } else {
        None
    };

    // 6. The request, as the online-group service sees it.
    let request = PeerRequest {
        peer_id,
        base_url: String::new(),
        method: method.to_string(),
        path,
        access_token: bearer_token(parts.headers.get(AUTHORIZATION)),
        body: parsed,
        timeout_ms: None,
        sender_safety_code: Some(sender_safety_code),
    };
    // How long the service may take is bounded like everything else on a connection. A handling waits on other instances, each for a time of its own, and that adds up to well under `handler_timeout`; one that is still going after it is stuck. It is dropped where it stands, so that nothing of it holds a connection for ever, and the other instance gets one whole answer and no half of one: nothing of an answer is written until all of it is there to be written.
    let response = match tokio::time::timeout(handler_timeout, handler(request)).await {
        Ok(Ok(response)) => response,
        Err(_) => {
            // Debug and no more: whoever sends requests can make as many slow ones as they like, and it costs them nothing.
            tracing::debug!("the online-group service did not answer a request in time; the connection is not held for it");
            return json(
                StatusCode::GATEWAY_TIMEOUT,
                &json!({ "error": TOO_LATE }),
                true,
            );
        }
        Ok(Err(error)) => {
            // A refusal is in the service's own words, with the status it chose, for the instance that asked. Anything else went wrong on this side while answering, and what went wrong is this machine's business: it goes to the log, and the other instance gets one sentence and nothing of it.
            match error {
                super::LanError::Refused { status, message } => PeerResponse {
                    status,
                    body: json!({ "error": message }),
                },
                other => {
                    tracing::debug!(error = %other, "a request from another instance could not be answered");
                    PeerResponse {
                        status: 500,
                        body: json!({ "error": "对方没能处理这个请求。" }),
                    }
                }
            }
        }
    };
    // A status hyper cannot send, anything below 200, is a failure of this side and not an answer.
    let status = StatusCode::from_u16(response.status)
        .ok()
        .filter(|status| !status.is_informational())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    json(status, &response.body, false)
}

/// The path of a request, with its query if it has one, exactly as it came.
fn request_path(uri: &Uri) -> String {
    match uri.query() {
        Some(query) => format!("{}?{query}", uri.path()),
        None => uri.path().to_string(),
    }
}

/// The token in `Authorization: Bearer <token>`, and nothing else: any other
/// scheme, an empty token or no header at all is no token.
fn bearer_token(header: Option<&HeaderValue>) -> Option<String> {
    let header = header?.to_str().ok()?;
    let value = header.trim();
    let (scheme, rest) = value.split_once(char::is_whitespace)?;
    // As everywhere in HTTP, the scheme does not care about case.
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    (!token.is_empty()).then(|| token.to_string())
}

/// What can be the matter with the body of a POST. Each is an answer of its
/// own, and never more than the one sentence: nothing of this machine, of
/// the path a file lies on or of the call stack goes over the wire.
#[derive(Debug, PartialEq, Eq)]
enum BodyProblem {
    TooLarge,
    NotJson,
    /// The connection broke before the body was all there, or it took too
    /// long to arrive. There is no whole body to be had from it now.
    Interrupted,
}

impl BodyProblem {
    fn into_response(self) -> Response<Full<Bytes>> {
        match self {
            Self::TooLarge => json(
                StatusCode::PAYLOAD_TOO_LARGE,
                &json!({ "error": "请求的内容过大。" }),
                true,
            ),
            Self::NotJson => json(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "请求的内容不是有效的 JSON。" }),
                false,
            ),
            Self::Interrupted => json(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "请求没有读完。" }),
                true,
            ),
        }
    }

    /// Whether the rest of the body is still on its way and must not be read.
    fn leaves_the_rest(&self) -> bool {
        matches!(self, Self::TooLarge | Self::Interrupted)
    }
}

/// Whether the headers say the body is larger than is read.
fn says_too_large(headers: &hyper::HeaderMap) -> bool {
    headers
        .get(CONTENT_LENGTH)
        .and_then(|length| length.to_str().ok())
        .and_then(|length| length.trim().parse::<u64>().ok())
        .is_some_and(|length| length > MAX_BODY_BYTES as u64)
}

/// The body of a request as one JSON value, by `deadline` and no later. An
/// empty body is not JSON, and neither is a body that is not all there. Nor
/// is anything but an object or an array: that is all the service is ever
/// sent, and it is what the version before this one took.
async fn read_json<B>(mut body: B, deadline: tokio::time::Instant) -> Result<Value, BodyProblem>
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    let mut bytes = Vec::new();
    loop {
        // One deadline for the whole body: a body that arrives a byte at a time is not given a fresh minute for each byte.
        let frame = match tokio::time::timeout_at(deadline, body.frame()).await {
            Ok(Some(Ok(frame))) => frame,
            Ok(None) => break,
            // Why is for the log on this machine, and the other end gets the one sentence.
            Ok(Some(Err(error))) => {
                tracing::debug!(%error, "the body of a request from another instance could not be read");
                return Err(BodyProblem::Interrupted);
            }
            Err(_) => {
                tracing::debug!(
                    "the body of a request from another instance did not all arrive in time"
                );
                return Err(BodyProblem::Interrupted);
            }
        };
        let data = frame.into_data().map_err(|_| BodyProblem::NotJson)?;
        if bytes.len() + data.len() > MAX_BODY_BYTES {
            return Err(BodyProblem::TooLarge);
        }
        bytes.extend_from_slice(&data);
    }
    let value = serde_json::from_slice::<Value>(&bytes).map_err(|_| BodyProblem::NotJson)?;
    match value {
        Value::Object(_) | Value::Array(_) => Ok(value),
        _ => Err(BodyProblem::NotJson),
    }
}

fn method_not_allowed() -> Response<Full<Bytes>> {
    let mut response = json(
        StatusCode::METHOD_NOT_ALLOWED,
        &json!({ "error": "只支持 GET 和 POST。" }),
        false,
    );
    response
        .headers_mut()
        .insert(hyper::header::ALLOW, HeaderValue::from_static("GET, POST"));
    response
}

/// A JSON response. With `close`, the connection is not kept for another
/// request after it.
fn json(status: StatusCode, body: &Value, close: bool) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from(body.to_string())));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    if close {
        headers.insert(CONNECTION, HeaderValue::from_static("close"));
    }
    response
}

/// Takes any client certificate, at the handshake.
///
/// What the handshake then makes the client do is sign with the key behind
/// that certificate, which is all that is settled there: the client holds the
/// key of the certificate it showed. Whether that certificate is an
/// instance's, and which instance, is decided per request in [`handle`],
/// where a refusal can say why.
#[derive(Debug)]
pub(crate) struct AnyClientCert {
    algorithms: WebPkiSupportedAlgorithms,
}

impl ClientCertVerifier for AnyClientCert {
    fn offer_client_auth(&self) -> bool {
        true
    }

    fn client_auth_mandatory(&self) -> bool {
        false
    }

    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        // An empty list tells the client to send whatever certificate it has, which is what can be judged.
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::super::api::{BoxFuture, LanError};
    use super::super::pins::{Verdict, MAX_PINS, PINS_FILE};
    use super::super::testing::{
        self, get, post, read_head, read_reply, try_connect, RawClient, Scratch, SOON,
    };
    use std::path::Path;

    const LOCALHOST: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

    /// The refusal to whoever cannot prove who they are, as it goes over the wire.
    const NEEDS_A_CERTIFICATE: &str = r#"{"error":"需要有效的实例证书。"}"#;

    /// A refusal under `error`, as it goes over the wire.
    fn said(error: &str) -> String {
        json!({ "error": error }).to_string()
    }

    /// A record file that is already full, and everybody in it known for
    /// longer than a device stays new: nothing in it gives way for a
    /// newcomer. `known` are in it by certificates that exist.
    fn write_full_record(dir: &Path, known: &[&TlsIdentity]) {
        let long_ago = (Utc::now() - chrono::TimeDelta::days(3))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut peers = serde_json::Map::new();
        for identity in known {
            peers.insert(
                identity.instance_id().to_string(),
                json!({ "fingerprint": identity.fingerprint(), "firstSeenAt": long_ago }),
            );
        }
        // A place is left for this instance's own entry, which never gives way: the record is full once it is opened, and no fuller.
        for n in 0..MAX_PINS - 1 - known.len() {
            peers.insert(
                format!("old-{n:04}"),
                json!({ "fingerprint": format!("{n:064x}"), "firstSeenAt": long_ago }),
            );
        }
        std::fs::write(
            dir.join(PINS_FILE),
            serde_json::to_vec(&json!({ "version": 1, "peers": peers })).expect("JSON"),
        )
        .expect("the record");
    }

    /// A server on a port of its own, with a record and a handler that
    /// answers every request with the request itself.
    struct Fixture {
        server: Option<Server>,
        address: SocketAddr,
        identity: TlsIdentity,
        pins: Arc<Pins>,
        handler: Arc<RwLock<Option<PeerHandler>>>,
        // Last, so that it is gone after the server is: the record's directory is this one.
        scratch: Scratch,
    }

    async fn start(limits: Limits) -> Fixture {
        start_over(limits, |_| {}).await
    }

    /// A server as [`start`] makes one, after `before` has had its way with
    /// the directory the record is kept in, and before the record is read.
    async fn start_over(limits: Limits, before: impl FnOnce(&Path)) -> Fixture {
        let scratch = Scratch::new("server");
        before(scratch.path());
        let identity = TlsIdentity::make("server", Utc::now()).expect("an identity");
        let pins = Arc::new(
            Pins::open(
                Some(scratch.path().join(PINS_FILE)),
                "server",
                identity.fingerprint(),
            )
            .expect("a record"),
        );
        let handler = Arc::new(RwLock::new(Some(testing::echo_handler())));
        let server = Server::listen(
            LOCALHOST,
            0,
            &identity,
            Arc::new(Shared {
                pins: pins.clone(),
                handler: handler.clone(),
            }),
            limits,
        )
        .await
        .expect("listening");
        let address = server.local_addr();
        assert_eq!(address.ip(), LOCALHOST);
        assert_ne!(address.port(), 0);
        Fixture {
            server: Some(server),
            address,
            identity,
            pins,
            handler,
            scratch,
        }
    }

    /// An identity made now, for an instance called `id`.
    fn who(id: &str) -> TlsIdentity {
        TlsIdentity::make(id, Utc::now()).expect("an identity")
    }

    /// One request on a connection of its own, with `identity` shown.
    async fn answer(
        address: SocketAddr,
        identity: Option<&TlsIdentity>,
        request: &[u8],
    ) -> testing::Reply {
        let mut client = RawClient::connect(address, identity).await;
        client.ask(request).await
    }

    /// A handler that answers with `response`, or gives up with what `gives_up` says.
    fn answering(response: PeerResponse) -> PeerHandler {
        Arc::new(move |_request| {
            let response = response.clone();
            let future: BoxFuture<'static, Result<PeerResponse, LanError>> =
                Box::pin(async move { Ok(response) });
            future
        })
    }

    /// A handler that gives up with `error`.
    fn giving_up(error: LanError) -> PeerHandler {
        Arc::new(move |_request| {
            let error = error.clone();
            let future: BoxFuture<'static, Result<PeerResponse, LanError>> =
                Box::pin(async move { Err(error) });
            future
        })
    }

    /// How long the server took to close, and that it did within `SOON`.
    async fn closed(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> (Duration, Vec<u8>) {
        let opened = Instant::now();
        let mut heard = Vec::new();
        // Closed the abrupt way, by a reset, is closed all the same.
        let _ = tokio::time::timeout(SOON, stream.read_to_end(&mut heard))
            .await
            .expect("the server did not close");
        (opened.elapsed(), heard)
    }

    /// A body of so many pieces and no more, for [`read_json`] alone: what
    /// comes off a connection, without a connection.
    struct Pieces {
        pieces: std::collections::VecDeque<Bytes>,
        /// Whether the body ends by the connection breaking.
        broken: bool,
        /// Whether the body never says another thing.
        stalled: bool,
    }

    impl hyper::body::Body for Pieces {
        type Data = Bytes;
        type Error = io::Error;

        fn poll_frame(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
        ) -> Poll<Option<Result<hyper::body::Frame<Bytes>, io::Error>>> {
            if let Some(data) = self.pieces.pop_front() {
                return Poll::Ready(Some(Ok(hyper::body::Frame::data(data))));
            }
            if self.stalled {
                return Poll::Pending;
            }
            Poll::Ready(if self.broken {
                Some(Err(io::Error::other("the connection broke")))
            } else {
                None
            })
        }
    }

    /// A body of the given pieces, each as many blank bytes as said, that ends as [`read_json`] should see a body end.
    fn pieces(sizes: &[usize]) -> Pieces {
        Pieces {
            pieces: sizes
                .iter()
                .map(|size| Bytes::from(vec![b' '; *size]))
                .collect(),
            broken: false,
            stalled: false,
        }
    }

    /// A body of the given pieces, that ends by the connection breaking.
    fn pieces_then_broken(sizes: &[usize]) -> Pieces {
        Pieces {
            broken: true,
            ..pieces(sizes)
        }
    }

    /// A body of the given pieces, that then never says another thing.
    fn pieces_then_stalled(sizes: &[usize]) -> Pieces {
        Pieces {
            stalled: true,
            ..pieces(sizes)
        }
    }

    /// A body whose pieces are exactly these, in this order.
    fn pieces_of<const N: usize>(each: [Bytes; N]) -> Pieces {
        Pieces {
            pieces: each.into_iter().collect(),
            broken: false,
            stalled: false,
        }
    }

    /// A JSON document of exactly `bytes`: an array of zeros, and a space
    /// after it. `bytes` has to be even and at least 4.
    fn json_of_len(bytes: usize) -> Vec<u8> {
        assert!(bytes >= 4, "{bytes}");
        assert_eq!(bytes % 2, 0, "{bytes}");
        let mut document = Vec::with_capacity(bytes);
        document.push(b'[');
        for _ in 0..(bytes - 4) / 2 {
            document.extend_from_slice(b"0,");
        }
        document.extend_from_slice(b"0] ");
        assert_eq!(document.len(), bytes);
        document
    }

    #[test]
    fn the_limits_are_what_a_lan_needs() {
        let limits = Limits::default();
        assert_eq!(limits.handshake_timeout, Duration::from_secs(10));
        assert_eq!(limits.header_timeout, Duration::from_secs(20));
        assert_eq!(limits.request_timeout, Duration::from_secs(60));
        assert_eq!(limits.handler_timeout, Duration::from_secs(60));
        assert_eq!(limits.max_connections, 64);
        // The two pools are each under the total, and over what one machine needs: the rest is for other addresses.
        assert!(
            MAX_WITHOUT_CERTIFICATE < MAX_PER_SOURCE && MAX_PER_SOURCE < limits.max_connections
        );
    }

    /// An address to count connections from, in a private range that no test
    /// ever listens on.
    fn source(n: u32) -> IpAddr {
        IpAddr::V4(Ipv4Addr::from(0x0a00_0000 | n))
    }

    /// What is held, by address and without a certificate.
    fn held(admission: &Admission) -> (HashMap<IpAddr, usize>, usize) {
        let held = util::lock(&admission.held);
        (held.by_source.clone(), held.bare)
    }

    #[test]
    fn one_address_is_given_sixteen_places_and_no_more_while_another_is_served_all_the_same() {
        let admission = Arc::new(Admission::default());
        let here = source(1);
        let there = source(2);
        let mut places = Vec::new();
        for _ in 0..MAX_PER_SOURCE {
            places.push(
                admission
                    .place(here, places.len(), 64)
                    .expect("a place for one more"),
            );
        }
        let (by_source, bare) = held(&admission);
        assert_eq!(by_source.get(&here), Some(&MAX_PER_SOURCE));
        assert_eq!(bare, 0);

        // The seventeenth from the same address gets none. Another address gets one all the same: the limit is on the address, not on everybody at once.
        assert!(
            admission.place(here, MAX_PER_SOURCE, 64).is_none(),
            "a seventeenth place was given out to one address"
        );
        let other = admission
            .place(there, MAX_PER_SOURCE, 64)
            .expect("a place for another address");
        assert_eq!(other.source, there);
        assert_eq!(held(&admission).0.get(&there), Some(&1));

        // A place given back is a place to give out again, whichever address asks for it.
        drop(places.pop().expect("one of them"));
        let again = admission
            .place(here, MAX_PER_SOURCE, 64)
            .expect("a place again once one is given back");
        drop(again);
        drop(places);
        drop(other);
        let (by_source, bare) = held(&admission);
        assert!(
            by_source.is_empty(),
            "an address with nothing held was kept"
        );
        assert_eq!(bare, 0);
    }

    #[test]
    fn the_total_is_over_both_pools_together() {
        let admission = Arc::new(Admission::default());
        let mut places = Vec::new();
        for _ in 0..MAX_WITHOUT_CERTIFICATE {
            let place = admission
                .place(source(1), places.len(), MAX_WITHOUT_CERTIFICATE + 1)
                .expect("a place");
            places.push(
                admission
                    .without_certificate(place)
                    .expect("room for one more without a certificate"),
            );
        }
        // Every place without a certificate is taken, and the one left over altogether goes to whichever asks first.
        let last = admission
            .place(source(2), places.len(), MAX_WITHOUT_CERTIFICATE + 1)
            .expect("the last place altogether");
        assert!(
            admission
                .place(source(3), places.len() + 1, MAX_WITHOUT_CERTIFICATE + 1)
                .is_none(),
            "a place was given out past the total"
        );
        drop(last);
        drop(places);
        let (by_source, bare) = held(&admission);
        assert!(by_source.is_empty());
        assert_eq!(bare, 0);
    }

    #[test]
    fn at_most_eight_places_are_held_by_connections_that_show_no_certificate() {
        let admission = Arc::new(Admission::default());
        let here = source(1);
        let without_a_certificate = |admission: &Arc<Admission>| {
            let place = admission.place(here, 0, 64).expect("a place");
            admission.without_certificate(place)
        };
        let mut bare = Vec::new();
        for _ in 0..MAX_WITHOUT_CERTIFICATE {
            let place = without_a_certificate(&admission).expect("room for one more");
            assert!(place.bare);
            bare.push(place);
        }

        // The ninth gets none, and holds nothing against its address either: its place went back with it.
        assert!(without_a_certificate(&admission).is_none());
        let (by_source, bare_held) = held(&admission);
        assert_eq!(by_source.get(&here), Some(&MAX_WITHOUT_CERTIFICATE));
        assert_eq!(bare_held, MAX_WITHOUT_CERTIFICATE);

        // A connection that shows a certificate is not one of these, and comes in while all of them are held.
        let certified = admission.place(here, 0, 64).expect("a place");
        assert!(!certified.bare);
        assert_eq!(
            held(&admission).0.get(&here),
            Some(&(MAX_WITHOUT_CERTIFICATE + 1))
        );

        // One of them gone, and the next without a certificate gets in again.
        drop(bare.pop().expect("one of them"));
        let again = without_a_certificate(&admission).expect("room again once one is given back");
        drop(again);
        drop(bare);
        drop(certified);
        let (by_source, bare_held) = held(&admission);
        assert!(by_source.is_empty());
        assert_eq!(bare_held, 0);
    }

    #[test]
    fn a_connection_let_go_of_is_said_of_at_most_once_a_minute_from_an_address() {
        let admission = Admission::default();
        let at = Instant::now();

        assert!(admission.due(source(1), at));
        // Not again from the same address inside the minute, however many of its connections are let go of, ...
        assert!(!admission.due(source(1), at + Duration::from_secs(59)));
        // ... and from no address at all inside a second of the last saying: a saying per address is still a flood where there are addresses enough.
        assert!(!admission.due(source(2), at + Duration::from_millis(999)));
        assert!(admission.due(source(2), at + SAID_OF_SPACING));
        assert!(admission.due(source(1), at + SAID_OF_INTERVAL));

        // Addresses enough to fill what is kept of them: what a minute has gone by since is let go of, and the table with it.
        {
            let mut said = util::lock(&admission.said_of);
            for n in 0..SAID_OF_ADDRESSES {
                said.by_source.insert(source(n as u32), at);
            }
        }
        assert!(admission.due(source(1), at + Duration::from_secs(120)));
        let said = util::lock(&admission.said_of);
        assert_eq!(
            said.by_source.len(),
            1,
            "what a minute had gone by since was kept"
        );
    }

    #[tokio::test]
    async fn whoever_only_speaks_tls_1_2_is_understood_all_the_same() {
        // Both versions are offered, so that an instance is reached by whatever
        // an older TLS library on the other end can speak.
        let fixture = start(Limits::default()).await;
        let bob = who("bob");
        let only_12 = testing::trusting_config_speaking(Some(&bob), &[&rustls::version::TLS12]);
        let (client, resumed) = RawClient::connect_with(Arc::new(only_12), fixture.address).await;
        assert!(!resumed);
        let stream = client.into_stream();
        assert_eq!(
            stream.get_ref().1.protocol_version(),
            Some(rustls::ProtocolVersion::TLSv1_2),
            "the handshake was not TLS 1.2"
        );
        let mut client = RawClient::from_stream(stream);
        assert_eq!(
            client.ask(&get("/api/online-groups/profile")).await.status,
            200
        );
        // What was proved on the older handshake is a certificate like any other: recorded.
        assert_eq!(
            fixture.pins.fingerprint_of("bob"),
            Some(bob.fingerprint().to_string())
        );
    }

    #[tokio::test]
    async fn a_request_without_a_certificate_is_refused_without_its_body_being_read() {
        let fixture = start(Limits::default()).await;

        // Nothing shown: refused in the words the window knows, and the connection is not kept.
        let mut client = RawClient::connect(fixture.address, None).await;
        let reply = client.ask(&get("/api/online-groups/profile")).await;
        assert_eq!(reply.status, 401);
        assert_eq!(reply.header("connection"), Some("close"));
        assert_eq!(
            reply.header("content-type"),
            Some("application/json; charset=utf-8")
        );
        assert_eq!(reply.text(), NEEDS_A_CERTIFICATE);
        assert!(
            client.rest(SOON).await.is_empty(),
            "something came after the refusal"
        );
        // Whoever showed nothing was recorded nowhere.
        assert_eq!(fixture.pins.len(), 1);

        // 4 MB on its way, of which all but the first 64 KiB is held back.
        let body = vec![b'x'; 4 * 1024 * 1024];
        let (mut reader, mut writer) = RawClient::connect(fixture.address, None).await.split();
        writer
            .write_all(&post("/api/online-groups/groups", body.len(), ""))
            .await
            .expect("the head");
        writer
            .write_all(&body[..64 * 1024])
            .await
            .expect("the first of the body");

        // The refusal comes while the rest has not been sent: it cannot have waited for the body.
        let head = tokio::time::timeout(SOON, read_head(&mut reader))
            .await
            .expect("the refusal does not wait for the body");
        assert_eq!(head.status, 401);
        assert_eq!(head.header("connection"), Some("close"));
        let mut rest = Vec::new();
        let to_the_end = tokio::time::timeout(SOON, reader.read_to_end(&mut rest))
            .await
            .expect("the server closed");
        // Closed the abrupt way, by a reset, is closed all the same.
        let _ = to_the_end;
        assert_eq!(String::from_utf8_lossy(&rest), NEEDS_A_CERTIFICATE);

        // The rest of the body is not taken: the connection is closed by then, and writing to it comes to nothing.
        let sent = tokio::time::timeout(SOON, writer.write_all(&body[64 * 1024..])).await;
        assert!(
            sent.is_ok_and(|result| result.is_err()),
            "the rest of the body was taken, or waited for"
        );
        assert_eq!(fixture.pins.len(), 1);

        // The same with the word to wait for the body first: no 100 ever comes, the refusal is the first thing said.
        let (mut reader, mut writer) = RawClient::connect(fixture.address, None).await.split();
        let request = post(
            "/api/online-groups/groups",
            body.len(),
            "Expect: 100-continue\r\n",
        );
        let head = async {
            writer.write_all(&request).await.expect("the head");
            read_head(&mut reader).await
        };
        let head = tokio::time::timeout(SOON, head)
            .await
            .expect("a reply without the body");
        assert_eq!(head.status, 401, "not a 100 Continue");
        assert_eq!(head.header("connection"), Some("close"));
    }

    #[tokio::test]
    async fn a_certificate_seen_for_the_first_time_is_accepted_and_recorded() {
        let fixture = start(Limits::default()).await;
        let bob = who("bob");
        assert!(!fixture.pins.is_pinned("bob"));

        // The request as the online-group service sees it. The sender's safety code is of the certificate on this connection, and of nothing else.
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        let reply = client
            .ask(&get("/api/online-groups/profile?instance=alice&x=1"))
            .await;
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.header("content-type"),
            Some("application/json; charset=utf-8")
        );
        assert_eq!(
            reply.json(),
            json!({
                "peerId": "bob",
                "baseUrl": "",
                "method": "GET",
                "path": "/api/online-groups/profile?instance=alice&x=1",
                "accessToken": null,
                "body": null,
                "timeoutMs": null,
                "senderSafetyCode": safety_code(bob.fingerprint()),
            })
        );
        assert!(
            reply.header("connection").is_none(),
            "the connection is kept"
        );

        // Recorded from that handshake, and nowhere before it.
        assert_eq!(
            fixture.pins.fingerprint_of("bob").as_deref(),
            Some(bob.fingerprint())
        );

        // The same connection carries the next request: the token the header carried, and the body as JSON.
        let payload = br#"{"group":"g1","n":2}"#;
        let mut request = post(
            "/api/online-groups/join",
            payload.len(),
            "Authorization: Bearer s3cr3t=tok\r\n",
        );
        request.extend_from_slice(payload);
        let reply = client.ask(&request).await;
        assert_eq!(reply.status, 200);
        assert_eq!(reply.json()["accessToken"], "s3cr3t=tok");
        assert_eq!(reply.json()["method"], "POST");
        assert_eq!(reply.json()["peerId"], "bob");
        assert_eq!(reply.json()["path"], "/api/online-groups/join");
        assert_eq!(reply.json()["body"], json!({ "group": "g1", "n": 2 }));

        // Without the header there is no token.
        let reply = client.ask(&get("/api/online-groups")).await;
        assert_eq!(reply.json()["accessToken"], Value::Null);
        assert_eq!(fixture.pins.check("bob", bob.fingerprint()), Verdict::Same);
        // And what came in is recorded with this instance, in the file of this run.
        fixture.pins.flush();
        let file: Value = serde_json::from_slice(
            &std::fs::read(fixture.scratch.path().join(PINS_FILE)).expect("the record"),
        )
        .expect("JSON");
        assert_eq!(file["peers"]["bob"]["fingerprint"], bob.fingerprint());
        assert_eq!(
            file["peers"]["server"]["fingerprint"],
            fixture.identity.fingerprint()
        );
    }

    #[tokio::test]
    async fn a_certificate_that_is_not_the_one_recorded_is_refused() {
        let fixture = start(Limits::default()).await;
        let first = who("bob");
        let other = who("bob");
        assert_ne!(first.fingerprint(), other.fingerprint());
        let path = get("/api/online-groups");
        assert_eq!(
            answer(fixture.address, Some(&first), &path).await.status,
            200
        );

        // The same id with another certificate: refused, and the record is as it was. Said so that whoever it is knows that its certificate is the one that changed, and who can let it in again.
        let reply = answer(fixture.address, Some(&other), &path).await;
        assert_eq!(reply.status, 401);
        assert_eq!(reply.text(), said(REPLACED_CERTIFICATE));
        assert_eq!(reply.header("connection"), Some("close"));
        assert_eq!(
            fixture.pins.fingerprint_of("bob").as_deref(),
            Some(first.fingerprint())
        );

        // This instance's own id, with a certificate made for it by somebody else: the same words, since to the record it is the same thing.
        let impostor = who("server");
        let reply = answer(fixture.address, Some(&impostor), &path).await;
        assert_eq!(reply.status, 401);
        assert_eq!(reply.text(), said(REPLACED_CERTIFICATE));
        assert_eq!(
            fixture.pins.fingerprint_of("server").as_deref(),
            Some(fixture.identity.fingerprint())
        );

        // The other certificate again, with the word to wait for the body first: no 100 comes before the refusal, which is the first thing said.
        let (mut reader, mut writer) = RawClient::connect(fixture.address, Some(&other))
            .await
            .split();
        let request = post(
            "/api/online-groups/join",
            4 * 1024 * 1024,
            "Expect: 100-continue\r\n",
        );
        let head = async {
            writer.write_all(&request).await.expect("the head");
            writer.flush().await.expect("the head said");
            read_head(&mut reader).await
        };
        let head = tokio::time::timeout(SOON, head)
            .await
            .expect("a reply without the body");
        assert_eq!(head.status, 401, "not a 100 Continue");
        assert_eq!(head.header("connection"), Some("close"));

        // Out of time either way. The handshake takes the certificate, since it proves a key; the request does not. Said as a certificate that cannot be checked, since that is what it is to whoever sent it.
        let at = Utc::now();
        let old = TlsIdentity::make("old", at - chrono::Duration::days(10 * 365 + 5))
            .expect("an identity");
        let early =
            TlsIdentity::make("early", at + chrono::Duration::days(3)).expect("an identity");
        for (id, identity) in [("old", &old), ("early", &early)] {
            let reply = answer(fixture.address, Some(identity), &path).await;
            assert_eq!(reply.status, 401, "{id}");
            assert_eq!(reply.text(), said(UNCHECKABLE_CERTIFICATE), "{id}");
            assert!(!fixture.pins.is_pinned(id), "{id} was recorded");
        }

        // Signed wrong: the last byte of the signature changed, so the certificate no longer signs itself.
        // The handshake takes it all the same, since all it asks is that the key answers for the certificate's key; the request is where it is refused. Told apart from no certificate at all, since it is another thing to do about it.
        let sound = who("sound");
        let mut der = sound.certificate_der().to_vec();
        let last = der.len() - 1;
        der[last] ^= 0x01;
        assert!(identity::read_certificate(&der).is_none());
        let config = Arc::new(testing::config_showing(&sound, der));
        let (mut client, resumed) = RawClient::connect_with(config, fixture.address).await;
        assert!(!resumed);
        let reply = client.ask(&path).await;
        assert_eq!(reply.status, 401);
        assert_eq!(reply.text(), said(UNCHECKABLE_CERTIFICATE));
        assert!(!fixture.pins.is_pinned("sound"));

        // The record is no longer than it began.
        assert_eq!(fixture.pins.len(), 2);
    }

    #[tokio::test]
    async fn a_first_sight_that_cannot_be_recorded_is_refused_without_its_body_being_read() {
        // A record already full, and everybody in it known for longer than a device stays new: nothing in it gives way for a newcomer. Carol is one of them, by a certificate that exists.
        let carol = who("carol");
        let fixture = start_over(Limits::default(), |dir| write_full_record(dir, &[&carol])).await;
        assert!(fixture.pins.is_full());
        assert_eq!(fixture.pins.len(), MAX_PINS);
        let bob = who("bob");
        assert_eq!(
            fixture.pins.check("bob", bob.fingerprint()),
            Verdict::NoRoom
        );
        let path = get("/api/online-groups");

        // Refused at once, the connection not kept, and nobody asked anything. The fourth thing that can be the matter, in its own words: the record over here is full, and it is over here that it would have to be made room in.
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        let reply = client.ask(&path).await;
        assert_eq!(reply.status, 401);
        assert_eq!(reply.text(), said(FULL_RECORD));
        assert_eq!(reply.header("connection"), Some("close"));
        assert!(
            client.rest(SOON).await.is_empty(),
            "something came after the refusal"
        );
        assert!(!fixture.pins.is_pinned("bob"));
        assert_eq!(fixture.pins.len(), MAX_PINS);

        // Nor is the body waited for: 4 MB on its way, of which all but the first 64 KiB is held back, and the refusal comes before it.
        let body = vec![b'x'; 4 * 1024 * 1024];
        let (mut reader, mut writer) = RawClient::connect(fixture.address, Some(&bob))
            .await
            .split();
        writer
            .write_all(&post("/api/online-groups/groups", body.len(), ""))
            .await
            .expect("the head");
        writer
            .write_all(&body[..64 * 1024])
            .await
            .expect("the first of the body");
        let head = tokio::time::timeout(SOON, read_head(&mut reader))
            .await
            .expect("the refusal does not wait for the body");
        assert_eq!(head.status, 401);
        assert_eq!(head.header("connection"), Some("close"));
        let mut rest = Vec::new();
        let to_the_end = tokio::time::timeout(SOON, reader.read_to_end(&mut rest))
            .await
            .expect("the server closed");
        // Closed the abrupt way, by a reset, is closed all the same.
        let _ = to_the_end;
        assert_eq!(String::from_utf8_lossy(&rest), said(FULL_RECORD));
        let sent = tokio::time::timeout(SOON, writer.write_all(&body[64 * 1024..])).await;
        assert!(
            sent.is_ok_and(|result| result.is_err()),
            "the rest of the body was taken, or waited for"
        );

        // Whoever is recorded gets in all the same, on that record: the record is full, and not broken.
        let reply = answer(fixture.address, Some(&carol), &path).await;
        assert_eq!(reply.status, 200);
        assert_eq!(fixture.pins.len(), MAX_PINS);
    }

    #[tokio::test]
    async fn whatever_is_not_tls_is_let_go_of_without_a_word() {
        let fixture = start(Limits::default()).await;
        let said: [&[u8]; 4] = [
            // HTTP in the clear, which is what a browser or a scanner says first.
            b"GET /api/online-groups HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            b"POST /api/online-groups/join HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}",
            b"hello there\r\n",
            // A record of a kind TLS does not have.
            &[0x00, 0x03, 0x01, 0x00, 0x00],
        ];
        for said in said {
            let mut plain = TcpStream::connect(fixture.address).await.expect("connect");
            plain.write_all(said).await.expect("said");
            let (took, heard) = closed(&mut plain).await;
            assert!(heard.is_empty(), "{said:?}: something came back");
            assert!(took < Duration::from_secs(2), "{said:?}: held for {took:?}");
        }
        // The port is as good as it was.
        let bob = who("bob");
        assert_eq!(
            answer(fixture.address, Some(&bob), &get("/api/online-groups"))
                .await
                .status,
            200
        );
    }

    #[tokio::test]
    async fn nothing_but_the_online_group_service_is_served() {
        let fixture = start(Limits::default()).await;
        let mut client = RawClient::connect(fixture.address, Some(&who("bob"))).await;
        for path in [
            "/api/online-groups",
            "/api/online-groups/",
            "/api/online-groups/x/y?z=1",
        ] {
            let reply = client.ask(&get(path)).await;
            assert_eq!(reply.status, 200, "{path}");
            assert_eq!(reply.json()["path"], path);
        }
        // The query is no part of where a request goes; the case of the path is.
        for path in [
            "/",
            "/api",
            "/api/",
            "/api/online-groupsX",
            "/api/online-group",
            "/api/online-groupsx/profile",
            "/x/api/online-groups",
            "/API/online-groups",
        ] {
            let reply = client.ask(&get(path)).await;
            assert_eq!(reply.status, 404, "{path}");
            assert_eq!(reply.text(), r#"{"error":"没有这个接口。"}"#, "{path}");
        }
        // The two methods there are, and no others. Only the head is read for the one whose replies have no body.
        for method in ["PUT", "DELETE", "OPTIONS", "PATCH", "TRACE", "HEAD"] {
            let request = format!("{method} /api/online-groups HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n");
            let reply = if method == "HEAD" {
                client.ask_head(request.as_bytes()).await
            } else {
                client.ask(request.as_bytes()).await
            };
            assert_eq!(reply.status, 405, "{method}");
            assert_eq!(reply.header("allow"), Some("GET, POST"), "{method}");
            if method != "HEAD" {
                assert_eq!(
                    reply.text(),
                    r#"{"error":"只支持 GET 和 POST。"}"#,
                    "{method}"
                );
            }
        }
        // The method is judged before the path is looked at.
        let reply = client
            .ask(b"PUT /nowhere HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n")
            .await;
        assert_eq!(reply.status, 405);

        // All of that is said without anybody being asked: it is the same with no service attached, and then the service is said to be missing.
        *util::write(&fixture.handler) = None;
        assert_eq!(client.ask(&get("/nowhere")).await.status, 404);
        assert_eq!(client.ask(b"DELETE /api/online-groups HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n").await.status, 405);
        for path in ["/api/online-groups", "/api/online-groups/x"] {
            let reply = client.ask(&get(path)).await;
            assert_eq!(reply.status, 503, "{path}");
            assert_eq!(
                reply.text(),
                r#"{"error":"在线群组服务尚未就绪。"}"#,
                "{path}"
            );
        }
        // With one attached, the same connection is good again.
        *util::write(&fixture.handler) = Some(testing::echo_handler());
        assert_eq!(client.ask(&get("/api/online-groups")).await.status, 200);
    }

    #[tokio::test]
    async fn a_body_that_is_not_json_is_refused_in_one_sentence_and_the_connection_stays() {
        let fixture = start(Limits::default()).await;
        let (handler, requests) = testing::counting_echo();
        *util::write(&fixture.handler) = Some(handler);
        let mut client = RawClient::connect(fixture.address, Some(&who("bob"))).await;
        let not_json: [(&str, &[u8]); 10] = [
            ("nothing", b""),
            ("cut short", br#"{"a":1"#),
            ("text", b"hello"),
            ("a number", b"12"),
            ("a word", b"true"),
            ("nothing at all", b"null"),
            ("a string", br#""text""#),
            ("two values", b"{} {}"),
            ("a comment", b"{/* none of that */}"),
            ("not text", b"\xff\xfe"),
        ];
        for (said, body) in not_json {
            let mut request = post("/api/online-groups/x", body.len(), "");
            request.extend_from_slice(body);
            let reply = client.ask(&request).await;
            assert_eq!(reply.status, 400, "{said}");
            assert_eq!(
                reply.text(),
                r#"{"error":"请求的内容不是有效的 JSON。"}"#,
                "{said}"
            );
            assert!(
                reply.header("connection").is_none(),
                "{said}: the connection is not kept"
            );
        }
        // None of them reached the service, and it is asked on the same connection after them.
        assert_eq!(requests.load(Ordering::SeqCst), 0);
        assert_eq!(client.ask(&get("/api/online-groups")).await.status, 200);
        assert_eq!(requests.load(Ordering::SeqCst), 1);

        // An object and an array are what the service is sent, in one piece or in chunks.
        let payload = br#"{"group":"g1","members":["alice","bob"],"n":2}"#;
        let mut request = post("/api/online-groups/join", payload.len(), "");
        request.extend_from_slice(payload);
        let reply = client.ask(&request).await;
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.json()["body"],
            json!({"group": "g1", "members": ["alice", "bob"], "n": 2})
        );

        let chunked = b"POST /api/online-groups/sync HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n[1,2,3,\r\n4\r\n456]\r\n0\r\n\r\n";
        let reply = client.ask(chunked).await;
        assert_eq!(reply.status, 200, "{}", reply.text());
        assert_eq!(reply.json()["body"], json!([1, 2, 3, 456]));
        assert_eq!(requests.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_body_too_large_is_refused_without_being_read() {
        let fixture = start(Limits::default()).await;
        let (handler, requests) = testing::counting_echo();
        *util::write(&fixture.handler) = Some(handler);
        let bob = who("bob");

        // Said in the headers to be more than is read: the headers are enough, and not a byte of the body is.
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        let mut request = post("/api/online-groups/x", MAX_BODY_BYTES + 1, "");
        request.extend_from_slice(b"[0");
        let reply = client.ask(&request).await;
        assert_eq!(reply.status, 413);
        assert_eq!(reply.text(), r#"{"error":"请求的内容过大。"}"#);
        assert_eq!(reply.header("connection"), Some("close"));
        assert!(client.rest(SOON).await.is_empty());
        assert_eq!(requests.load(Ordering::SeqCst), 0);

        // Exactly the most there is, is read whole and handed over.
        // How long that takes is the machine's to say, and not what is asked
        // here: ten mebibytes are a lot to carry, more so on one that is busy.
        // So it is waited for as long as the server itself could take and then
        // some, which is no limit at all on a server that is whole: past its
        // own deadline it has said something or let go.
        let as_long_as_it_takes = Limits::default().request_timeout + SOON;
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        let payload = json_of_len(MAX_BODY_BYTES);
        let mut request = post("/api/online-groups/x", payload.len(), "");
        request.extend_from_slice(&payload);
        let reply = tokio::time::timeout(as_long_as_it_takes, client.ask(&request))
            .await
            .expect("answered in time");
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.json()["body"].as_array().expect("the array").len(),
            (MAX_BODY_BYTES - 2) / 2
        );
        assert!(reply.header("connection").is_none());
        assert_eq!(requests.load(Ordering::SeqCst), 1);

        // One byte more than that, in pieces with no length said: stopped where what has come passes the limit.
        let (mut reader, mut writer) = RawClient::connect(fixture.address, Some(&bob))
            .await
            .split();
        let head = b"POST /api/online-groups/x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
        writer.write_all(head).await.expect("the head");
        let sending = tokio::spawn(async move {
            let document = json_of_len(MAX_BODY_BYTES + 2);
            for piece in document.chunks(64 * 1024) {
                let mut said = format!("{:x}\r\n", piece.len()).into_bytes();
                said.extend_from_slice(piece);
                said.extend_from_slice(b"\r\n");
                // Failing to write is how this ends: the server has let go of the connection by then.
                // Flushed every time: a TLS layer keeps what it could not put on the socket yet,
                // and the last of a body must not stay behind with it.
                if writer.write_all(&said).await.is_err() || writer.flush().await.is_err() {
                    return;
                }
            }
            if writer.write_all(b"0\r\n\r\n").await.is_ok() {
                let _ = writer.flush().await;
            }
        });
        let reply = tokio::time::timeout(as_long_as_it_takes, read_reply(&mut reader))
            .await
            .expect("answered in time");
        assert_eq!(reply.status, 413);
        assert_eq!(reply.text(), r#"{"error":"请求的内容过大。"}"#);
        assert_eq!(reply.header("connection"), Some("close"));
        sending.abort();
        assert_eq!(requests.load(Ordering::SeqCst), 1);

        // A body that never arrives whole, because the other end stopped sending it: not JSON, and the connection is not kept.
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        client.say(&post("/api/online-groups/x", 100, "")).await;
        let reply = client.exchange(b"{\"a\":").await;
        assert_eq!(reply.status, 400);
        assert_eq!(reply.text(), r#"{"error":"请求没有读完。"}"#);
        assert_eq!(reply.header("connection"), Some("close"));
        assert_eq!(requests.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_certificate_that_fails_is_refused_before_anything_is_said_of_the_body() {
        let fixture = start(Limits::default()).await;
        let (handler, requests) = testing::counting_echo();
        *util::write(&fixture.handler) = Some(handler);
        let bob = who("bob");
        assert_eq!(
            answer(fixture.address, Some(&bob), &get("/api/online-groups"))
                .await
                .status,
            200
        );
        let other = who("bob");
        let refused = |reply: testing::Reply| {
            (
                reply.status,
                reply.text(),
                reply.header("connection").map(str::to_string),
            )
        };
        let certificate = || (401, said(REPLACED_CERTIFICATE), Some("close".to_string()));

        // Each of the three ways a body is refused, under a good certificate that is not the one recorded for its id: what is refused is the certificate, and the body is neither read nor waited for. The words are the ones for a certificate that changed: to the record, that is what this is.
        let (mut reader, mut writer) = RawClient::connect(fixture.address, Some(&other))
            .await
            .split();
        let request = post("/api/online-groups/x", MAX_BODY_BYTES + 1, "");
        writer.write_all(&request).await.expect("the head");
        writer.flush().await.expect("said");
        assert_eq!(refused(read_reply(&mut reader).await), certificate());

        // Said whole, in one piece, and the writing side closed behind it at once.
        let not_json = b"POST /api/online-groups/x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 5\r\n\r\n{oops";
        let mut client = RawClient::connect(fixture.address, Some(&other)).await;
        assert_eq!(refused(client.exchange(not_json).await), certificate());

        let mut client = RawClient::connect(fixture.address, Some(&other)).await;
        client.say(&post("/api/online-groups/x", 100, "")).await;
        let reply = tokio::time::timeout(SOON, client.reply())
            .await
            .expect("answered without the body");
        assert_eq!(refused(reply), certificate());
        assert_eq!(requests.load(Ordering::SeqCst), 1, "a body was handed over");
    }

    #[tokio::test]
    async fn whoever_has_said_all_it_came_to_say_is_answered_all_the_same() {
        let fixture = start(Limits::default()).await;
        let (handler, requests) = testing::counting_echo();
        *util::write(&fixture.handler) = Some(handler);
        let bob = who("bob");

        // Whole requests, the writing side closed the moment each is said: a
        // small one, which may all be there before this end reads it, and one
        // too large to be.
        let mut whole = vec![get("/api/online-groups/profile")];
        for size in [200, 512 * 1024] {
            let body = format!(r#"{{"said":"{}"}}"#, "x".repeat(size));
            let mut request = post("/api/online-groups/join", body.len(), "");
            request.extend_from_slice(body.as_bytes());
            whole.push(request);
        }
        for request in &whole {
            let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
            let reply = client.exchange(request).await;
            assert_eq!(reply.status, 200, "{}", reply.text());
            // Answered in full, and then let go of: nothing is waited for from a side that has said it is done.
            assert!(
                client.rest(SOON).await.is_empty(),
                "something came after the answer"
            );
        }
        assert_eq!(requests.load(Ordering::SeqCst), whole.len());
    }

    #[tokio::test]
    async fn the_body_is_read_to_the_limit_and_no_further() {
        let deadline = tokio::time::Instant::now() + SOON;
        let mib = 1024 * 1024;
        let zeros = (MAX_BODY_BYTES - 2) / 2;

        // Exactly as much as is allowed, and JSON, in one piece or in two: read whole.
        let whole = Bytes::from(json_of_len(MAX_BODY_BYTES));
        let read = read_json(pieces_of([whole.clone()]), deadline)
            .await
            .expect("JSON, and within the limit");
        assert_eq!(read.as_array().expect("an array").len(), zeros);
        let (first, second) = (whole.slice(..mib), whole.slice(mib..));
        let read = read_json(pieces_of([first, second]), deadline)
            .await
            .expect("JSON, and within the limit");
        assert_eq!(read.as_array().expect("an array").len(), zeros);

        // As much as is allowed but blank: within the limit all the same, and so it is the JSON that is refused.
        assert_eq!(
            read_json(pieces(&[mib; 10]), deadline).await,
            Err(BodyProblem::NotJson)
        );

        // More than is allowed, said at once.
        assert_eq!(
            read_json(pieces(&[MAX_BODY_BYTES + 1]), deadline).await,
            Err(BodyProblem::TooLarge)
        );

        // Or in pieces, far more of them than the limit holds: stopped at the piece where it passes, and the rest left where it was.
        let piece = 64 * 1024;
        let mut body = pieces(&vec![piece; 300]);
        assert_eq!(
            read_json(&mut body, deadline).await,
            Err(BodyProblem::TooLarge)
        );
        assert_eq!(300 - body.pieces.len(), MAX_BODY_BYTES / piece + 1);

        // A connection that breaks before the body is all there, after a little or after a lot.
        for said in [0, 1024] {
            let body = pieces_then_broken(&[said]);
            assert_eq!(
                read_json(body, deadline).await,
                Err(BodyProblem::Interrupted),
                "{said} bytes in"
            );
        }

        // One that stalls: not waited on past the deadline, whenever the deadline is.
        let body = pieces_then_stalled(&[16]);
        let read = read_json(body, tokio::time::Instant::now()).await;
        assert_eq!(read, Err(BodyProblem::Interrupted));
        let body = pieces_then_stalled(&[16]);
        let started = tokio::time::Instant::now();
        let read = read_json(body, started + Duration::from_millis(200)).await;
        assert_eq!(read, Err(BodyProblem::Interrupted));
        assert!(started.elapsed() >= Duration::from_millis(200));
    }

    #[test]
    fn the_token_is_what_the_bearer_header_says_and_nothing_else_is_one() {
        let cases: [(&str, Option<&str>); 12] = [
            ("Bearer abc", Some("abc")),
            ("bearer abc", Some("abc")),
            ("BEARER abc", Some("abc")),
            ("Bearer   abc  ", Some("abc")),
            ("Bearer abc==", Some("abc==")),
            ("Bearer a b", Some("a b")),
            ("\tBearer abc\t", Some("abc")),
            ("Bearer", None),
            ("Bearer ", None),
            ("", None),
            ("Basic abc", None),
            ("BearerX abc", None),
        ];
        for (said, expected) in cases {
            let header = HeaderValue::from_str(said).expect("a header value");
            assert_eq!(bearer_token(Some(&header)).as_deref(), expected, "{said:?}");
        }
        // No header, and one that is not text: neither has a token.
        assert_eq!(bearer_token(None), None);
        let bytes = HeaderValue::from_bytes(b"Bearer \xff").expect("a header value");
        assert_eq!(bearer_token(Some(&bytes)), None);
    }

    #[tokio::test]
    async fn a_certificate_is_judged_again_for_every_request_on_a_connection() {
        let fixture = start(Limits::default()).await;
        let address = fixture.address;
        let first = who("bob");
        let second = who("bob");
        let path = get("/api/online-groups");
        let first_config = Arc::new(testing::trusting_config(Some(&first)));
        let second_config = Arc::new(testing::trusting_config(Some(&second)));

        let mut kept = RawClient::connect_with(first_config.clone(), address)
            .await
            .0;
        assert_eq!(kept.ask(&path).await.status, 200);
        assert_eq!(
            fixture.pins.fingerprint_of("bob").as_deref(),
            Some(first.fingerprint())
        );

        // The record comes to hold another certificate for the instance
        // meanwhile, as it does when the instance is trusted anew. Asked again
        // on the very connection that was accepted: judged again, as for every
        // request, and refused this time.
        assert!(fixture.pins.replace("bob", second.fingerprint(), ""));
        let reply = kept.ask(&path).await;
        assert_eq!(reply.status, 401);
        assert_eq!(reply.text(), said(REPLACED_CERTIFICATE));
        assert_eq!(reply.header("connection"), Some("close"));

        // The certificate the record holds now is accepted, on a connection of its own.
        let mut other = RawClient::connect_with(second_config, address).await.0;
        let reply = other.ask(&path).await;
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.json()["senderSafetyCode"],
            safety_code(second.fingerprint())
        );

        // The certificate that was recorded before is refused on a connection of its own. No handshake it was accepted in is carried over to this one.
        let (mut again, resumed) = RawClient::connect_with(first_config, address).await;
        assert!(!resumed);
        let reply = again.ask(&path).await;
        assert_eq!(reply.status, 401);
        assert_eq!(reply.text(), said(REPLACED_CERTIFICATE));
        assert_eq!(
            fixture.pins.fingerprint_of("bob").as_deref(),
            Some(second.fingerprint())
        );

        // The second goes on as it began, on the connection it was accepted on.
        assert_eq!(other.ask(&path).await.status, 200);
    }

    #[tokio::test]
    async fn what_takes_too_long_is_let_go_of_on_time_and_nothing_else_is() {
        // Three lengths, far enough apart that how long a connection was held says which one let go of it.
        let limits = Limits {
            handshake_timeout: Duration::from_millis(400),
            header_timeout: Duration::from_millis(800),
            request_timeout: Duration::from_millis(1200),
            max_connections: 64,
            // Long enough never to be what lets go of a connection here.
            handler_timeout: Duration::from_secs(60),
        };
        let fixture = start(limits).await;
        let address = fixture.address;
        let bob = who("bob");
        // Not a moment before the limit, and not as late as the next longer one.
        let window = |limit: Duration| (limit.mul_f32(0.8), limit.mul_f32(1.7));

        // A connection that says nothing at all, or begins a handshake and stops in it, is not held for longer than a handshake may take.
        let (soon, late) = window(limits.handshake_timeout);
        for begun in [false, true] {
            let mut silent = TcpStream::connect(address).await.expect("connect");
            if begun {
                // The start of a ClientHello, and no more of it.
                silent
                    .write_all(&[0x16, 0x03, 0x01, 0x00, 0x10, 0x01])
                    .await
                    .expect("said");
            }
            let (took, heard) = closed(&mut silent).await;
            assert!(heard.is_empty());
            assert!(
                soon <= took && took < late,
                "begun = {begun}: held for {took:?}, not about {:?}",
                limits.handshake_timeout
            );
        }

        // A handshake that is done, and then no request or half of one: not held for longer than a request's head may take.
        let (soon, late) = window(limits.header_timeout);
        for half in [false, true] {
            let mut idle = RawClient::connect(address, None).await;
            if half {
                idle.say(b"GET /api/online-gro").await;
            }
            let mut stream = idle.into_stream();
            let (took, heard) = closed(&mut stream).await;
            assert!(heard.is_empty());
            assert!(
                soon <= took && took < late,
                "half = {half}: held for {took:?}, not about {:?}",
                limits.header_timeout
            );
        }

        // A request whose body stops coming: refused when the time a request may take is up, and not before.
        let (soon, late) = window(limits.request_timeout);
        let mut slow = RawClient::connect(address, Some(&bob)).await;
        slow.say(&post("/api/online-groups/x", 100, "")).await;
        slow.say(b"{\"a\":").await;
        let asked = Instant::now();
        let reply = tokio::time::timeout(SOON, slow.reply())
            .await
            .expect("answered");
        let took = asked.elapsed();
        assert_eq!(reply.status, 400);
        assert_eq!(reply.text(), r#"{"error":"请求没有读完。"}"#);
        assert_eq!(reply.header("connection"), Some("close"));
        assert!(
            soon <= took && took < late,
            "held for {took:?}, not about {:?}",
            limits.request_timeout
        );

        // None of that cost the port, or anybody else their turn: the same instance goes on being itself.
        assert_eq!(
            answer(address, Some(&bob), &get("/api/online-groups"))
                .await
                .status,
            200
        );
    }

    /// Connect, and try again until the server has made room: it sees a
    /// connection go a moment after the other end drops it.
    async fn connect_once_there_is_room(
        config: Arc<rustls::ClientConfig>,
        address: SocketAddr,
    ) -> tokio_rustls::client::TlsStream<TcpStream> {
        let deadline = tokio::time::Instant::now() + SOON;
        loop {
            match try_connect(config.clone(), address).await {
                Ok(stream) => return stream,
                Err(_) if tokio::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(error) => panic!("no room was made for the connection: {error}"),
            }
        }
    }

    #[tokio::test]
    async fn no_more_connections_are_held_than_said() {
        // Two altogether: under what one address may hold and under what may be held without a certificate, so that whatever lets go of a connection here is the total, over both kinds.
        let fixture = start(Limits {
            max_connections: 2,
            ..Limits::default()
        })
        .await;
        let certified = Arc::new(testing::trusting_config(Some(&who("bob"))));
        let bare = Arc::new(testing::trusting_config(None));
        let with_certificate = try_connect(certified.clone(), fixture.address)
            .await
            .expect("the first connection");
        let without = try_connect(bare.clone(), fixture.address)
            .await
            .expect("the second connection");

        // A third is let go of as it is accepted, so its handshake never finishes, whichever kind it is.
        for config in [certified.clone(), bare] {
            assert!(
                try_connect(config, fixture.address).await.is_err(),
                "a third connection was held"
            );
        }

        // One gone, and there is room again, as soon as the server has seen it go.
        drop(without);
        let third = connect_once_there_is_room(certified, fixture.address).await;
        let mut third = RawClient::from_stream(third);
        assert_eq!(third.ask(&get("/api/online-groups")).await.status, 200);
        // The first was kept to the end: the room there was came from the second going, and not from this one.
        drop(with_certificate);
    }

    #[tokio::test]
    async fn a_seventeenth_connection_from_one_address_is_let_go_of_and_the_address_is_served_again_once_one_goes(
    ) {
        let fixture = start(Limits::default()).await;
        // One instance, sixteen connections: as many as a device has shared groups to sync.
        let config = Arc::new(testing::trusting_config(Some(&who("bob"))));
        let mut held = Vec::new();
        for n in 0..MAX_PER_SOURCE {
            held.push(
                try_connect(config.clone(), fixture.address)
                    .await
                    .unwrap_or_else(|error| panic!("connection {}: {error}", n + 1)),
            );
        }
        // All sixteen are served, the last of them as much as the first.
        let mut sixteenth = RawClient::from_stream(held.pop().expect("one of them"));
        assert_eq!(sixteenth.ask(&get("/api/online-groups")).await.status, 200);
        held.push(sixteenth.into_stream());

        // The seventeenth from the same address is let go of as it is accepted, so its handshake never finishes.
        assert!(
            try_connect(config.clone(), fixture.address).await.is_err(),
            "a seventeenth connection from one address was held"
        );

        // One of the sixteen gone, and the next from that address is let in and served. (That an address other than this one is served all the while is asked of the count alone, in `one_address_is_given_sixteen_places_and_no_more_while_another_is_served_all_the_same`: this machine has the one loopback address to connect from.)
        drop(held.pop().expect("one of them"));
        let mut seventeenth =
            RawClient::from_stream(connect_once_there_is_room(config, fixture.address).await);
        assert_eq!(
            seventeenth.ask(&get("/api/online-groups")).await.status,
            200
        );
        drop(held);
    }

    #[tokio::test]
    async fn past_eight_connections_without_a_certificate_the_next_is_closed_and_certified_ones_are_still_let_in(
    ) {
        let fixture = start(Limits::default()).await;
        let bare = Arc::new(testing::trusting_config(None));
        let mut held = Vec::new();
        for n in 0..MAX_WITHOUT_CERTIFICATE {
            held.push(
                try_connect(bare.clone(), fixture.address)
                    .await
                    .unwrap_or_else(|error| panic!("connection {}: {error}", n + 1)),
            );
        }

        // The ninth: its handshake is done, and then it is closed, without a word. Its handshake may fail in the closing or finish just before it, and either way not a byte comes back, and nothing is waited for.
        let opened = Instant::now();
        let heard = match try_connect(bare, fixture.address).await {
            Err(_) => Vec::new(),
            Ok(stream) => RawClient::from_stream(stream).rest(SOON).await,
        };
        assert!(
            heard.is_empty(),
            "the ninth connection without a certificate was answered"
        );
        assert!(
            opened.elapsed() < Duration::from_secs(2),
            "the ninth was held before being closed"
        );

        // All the while a connection with a certificate on it is let in and served, the eight being still open.
        let mut certified = RawClient::connect(fixture.address, Some(&who("bob"))).await;
        assert_eq!(certified.ask(&get("/api/online-groups")).await.status, 200);
        assert_eq!(fixture.pins.len(), 2);

        // The eight are where they were: each is answered with the refusal, and closed with it.
        for stream in held {
            let mut client = RawClient::from_stream(stream);
            let reply = client.ask(&get("/api/online-groups")).await;
            assert_eq!(reply.status, 401);
            assert_eq!(reply.text(), NEEDS_A_CERTIFICATE);
            assert_eq!(reply.header("connection"), Some("close"));
        }
        assert_eq!(fixture.pins.len(), 2);
    }

    /// A handler that answers with the request itself after `while`.
    fn answering_after(while_: Duration) -> PeerHandler {
        Arc::new(move |request: PeerRequest| {
            let future: BoxFuture<'static, Result<PeerResponse, LanError>> = Box::pin(async move {
                tokio::time::sleep(while_).await;
                Ok(PeerResponse {
                    status: 200,
                    body: serde_json::to_value(&request).expect("a request is JSON"),
                })
            });
            future
        })
    }

    /// A handler that is never done answering: how many times it has been
    /// asked, and whether what it was asked is still being asked.
    fn never_answering() -> (PeerHandler, Arc<AtomicUsize>, Arc<AtomicBool>) {
        // Set down while the answering goes on, and so unset when it is given
        // up on, wherever that happens.
        struct StillAsked(Arc<AtomicBool>);
        impl Drop for StillAsked {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let asked = Arc::new(AtomicUsize::new(0));
        let still = Arc::new(AtomicBool::new(false));
        let counted = asked.clone();
        let said = still.clone();
        let handler: PeerHandler = Arc::new(move |_request: PeerRequest| {
            let counted = counted.clone();
            let said = said.clone();
            let future: BoxFuture<'static, Result<PeerResponse, LanError>> = Box::pin(async move {
                let _still_asked = StillAsked(said.clone());
                said.store(true, Ordering::SeqCst);
                counted.fetch_add(1, Ordering::SeqCst);
                std::future::pending().await
            });
            future
        });
        (handler, asked, still)
    }

    #[tokio::test]
    async fn a_handling_past_its_limit_ends_the_connection_with_one_whole_answer_and_nothing_of_it_left(
    ) {
        let limit = Duration::from_millis(400);
        let fixture = start(Limits {
            handler_timeout: limit,
            ..Limits::default()
        })
        .await;
        let bob = who("bob");
        let path = get("/api/online-groups");

        // Within the limit, with a good deal to spare however loaded the machine, the answer is the service's own.
        *util::write(&fixture.handler) = Some(answering_after(Duration::from_millis(50)));
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        let reply = client.ask(&path).await;
        assert_eq!(reply.status, 200);
        assert_eq!(reply.json()["peerId"], "bob");

        // Over it: the handling is given up on where it stands.
        let (handler, asked, still_asked) = never_answering();
        *util::write(&fixture.handler) = Some(handler);
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        let opened = Instant::now();
        client.say(&path).await;
        let reply = tokio::time::timeout(SOON, client.reply())
            .await
            .expect("an answer all the same");
        let took = opened.elapsed();
        assert!(
            took >= limit,
            "given up on before the limit, after {took:?}"
        );

        // One whole answer, and one that says what happened: not the half of the service's, of which nothing was ever there to write.
        assert_eq!(reply.status, 504);
        assert_eq!(reply.header("connection"), Some("close"));
        assert_eq!(reply.json(), json!({ "error": TOO_LATE }));
        assert!(
            client.rest(SOON).await.is_empty(),
            "something came after the answer"
        );
        // The request was handed over once, and nothing of the handling goes on behind the closed connection.
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        let deadline = tokio::time::Instant::now() + SOON;
        while still_asked.load(Ordering::SeqCst) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the handling was left going"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // The port is as good as it was.
        *util::write(&fixture.handler) = Some(testing::echo_handler());
        assert_eq!(answer(fixture.address, Some(&bob), &path).await.status, 200);
    }

    #[tokio::test]
    async fn stopping_lets_go_of_the_port_and_of_every_connection() {
        let mut fixture = start(Limits::default()).await;
        let address = fixture.address;
        let config = Arc::new(testing::trusting_config(Some(&who("bob"))));
        let mut open =
            RawClient::from_stream(try_connect(config, address).await.expect("connected"));
        assert_eq!(open.ask(&get("/api/online-groups")).await.status, 200);
        // One that is no further than a connection, its handshake still to come.
        let mut begun = TcpStream::connect(address).await.expect("connect");

        fixture.server.take().expect("listening").stop().await;

        // The port can be had again at once.
        let again = TcpListener::bind(address)
            .await
            .expect("the port was not let go of");
        // Nothing is held on to: both connections are closed, without a word.
        let (took, heard) = closed(&mut begun).await;
        assert!(heard.is_empty());
        assert!(took < SOON);
        let mut stream = open.into_stream();
        let (took, heard) = closed(&mut stream).await;
        assert!(heard.is_empty());
        assert!(took < SOON);
        drop(again);
    }

    #[tokio::test]
    async fn what_the_service_answers_is_what_goes_back_and_nothing_more() {
        let fixture = start(Limits::default()).await;
        let bob = who("bob");
        let path = get("/api/online-groups/x");
        let said: [(&str, PeerResponse, u16, Value); 6] = [
            (
                "an answer",
                PeerResponse {
                    status: 200,
                    body: json!({ "ok": true, "members": ["alice", "bob"] }),
                },
                200,
                json!({ "ok": true, "members": ["alice", "bob"] }),
            ),
            (
                "an error of the service's own",
                PeerResponse {
                    status: 404,
                    body: json!({ "error": "没有这个群。" }),
                },
                404,
                json!({ "error": "没有这个群。" }),
            ),
            (
                "something created",
                PeerResponse {
                    status: 201,
                    body: json!({ "id": "g1" }),
                },
                201,
                json!({ "id": "g1" }),
            ),
            (
                "a status nobody has registered, which is three digits all the same",
                PeerResponse {
                    status: 499,
                    body: json!({ "error": "made up" }),
                },
                499,
                json!({ "error": "made up" }),
            ),
            (
                "a status that is not one",
                PeerResponse {
                    status: 99,
                    body: json!({ "error": "made up" }),
                },
                500,
                json!({ "error": "made up" }),
            ),
            (
                "a status that only means the rest is coming",
                PeerResponse {
                    status: 101,
                    body: json!({ "error": "switching" }),
                },
                500,
                json!({ "error": "switching" }),
            ),
        ];
        for (said, response, status, body) in said {
            *util::write(&fixture.handler) = Some(answering(response));
            let reply = answer(fixture.address, Some(&bob), &path).await;
            assert_eq!(reply.status, status, "{said}");
            assert_eq!(
                reply.header("content-type"),
                Some("application/json; charset=utf-8"),
                "{said}"
            );
            assert_eq!(reply.json(), body, "{said}");
        }

        // The service refusing the request: in its own words, with the status it chose.
        *util::write(&fixture.handler) = Some(giving_up(LanError::Refused {
            status: 403,
            message: "访问令牌不对。".to_string(),
        }));
        let reply = answer(fixture.address, Some(&bob), &path).await;
        assert_eq!(reply.status, 403);
        assert_eq!(reply.json(), json!({ "error": "访问令牌不对。" }));

        // Anything else went wrong on this side, and is this machine's business: one sentence goes back, and none of what went wrong.
        let private = "the disk at /Users/somebody/Library is on fire, said unwrap()";
        let others = [
            LanError::Internal {
                message: private.to_string(),
            },
            LanError::Untrusted {
                message: private.to_string(),
            },
            LanError::Unreachable {
                message: private.to_string(),
            },
            LanError::InvalidAddress {
                message: private.to_string(),
            },
            LanError::Timeout,
        ];
        for error in others {
            let said = format!("{error:?}");
            *util::write(&fixture.handler) = Some(giving_up(error));
            let reply = answer(fixture.address, Some(&bob), &path).await;
            assert_eq!(reply.status, 500, "{said}");
            assert_eq!(
                reply.text(),
                r#"{"error":"对方没能处理这个请求。"}"#,
                "{said}"
            );
            assert!(reply.header("connection").is_none(), "{said}");
        }

        // A 204 has no body to give, and the connection is none the worse for the one the service meant to go with it.
        *util::write(&fixture.handler) = Some(answering(PeerResponse {
            status: 204,
            body: Value::Null,
        }));
        let mut client = RawClient::connect(fixture.address, Some(&bob)).await;
        assert_eq!(client.ask_head(&path).await.status, 204);
        *util::write(&fixture.handler) = Some(testing::echo_handler());
        assert_eq!(client.ask(&path).await.status, 200);
    }
}
