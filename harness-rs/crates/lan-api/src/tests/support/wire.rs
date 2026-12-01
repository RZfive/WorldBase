//! Servers that stand in for an upstream, and a client that sends a request as bytes and
//! reads the answer the same way: for the requests that have to go out exactly as written.
//!
//! Everything here binds the loopback address and lets the system pick the port, and dials
//! nothing but the loopback address. One of the servers answers over TLS, with a
//! certificate made for these tests alone and made anew every time they run (see
//! [`test_root`]).

use std::convert::Infallible;
use std::net::IpAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, Version};
use axum::response::Response;
use bytes::{Bytes, BytesMut};
use futures::{stream, StreamExt};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Notify};
use tokio::task::{JoinHandle, JoinSet};
use tokio_rustls::TlsAcceptor;

/// The loopback address: the only address anything here binds or dials.
pub(crate) const LOOPBACK: IpAddr = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);

/// How long the raw client waits for the parts of an answer before the test fails.
const WAIT: Duration = Duration::from_secs(20);

/// A request as the upstream got it.
#[derive(Debug)]
pub(crate) struct Seen {
    pub method: Method,
    pub version: Version,
    /// The path and the query string as they were on the request line.
    pub target: String,
    pub headers: HeaderMap,
    pub body: Bytes,
}

impl Seen {
    /// The values of a header joined with `, `, or none when it was not sent.
    pub(crate) fn header(&self, name: &str) -> Option<String> {
        let values = self
            .headers
            .get_all(name)
            .iter()
            .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
            .collect::<Vec<_>>();
        (!values.is_empty()).then(|| values.join(", "))
    }

    /// The names of the headers that were sent, lower-cased.
    pub(crate) fn header_names(&self) -> Vec<String> {
        self.headers
            .keys()
            .map(|name| name.as_str().to_owned())
            .collect()
    }

    pub(crate) fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// What to wait for before a streamed chunk of an answer is sent.
#[derive(Clone)]
pub(crate) enum Wait {
    /// A pause of this long.
    Pause(Duration),
    /// Until the test says so, which is how a test holds an answer open.
    Signal(Arc<Notify>),
}

/// What an upstream sends as the body of its answer. It is a recipe rather than the body
/// itself, since a body cannot be sent twice: the upstream makes a fresh one for each
/// request it answers.
#[derive(Clone)]
pub(crate) enum Shaped {
    /// A body of a known length, which goes out with a `Content-Length`.
    Fixed(Bytes),
    /// A body of no known length, which goes out in chunks.
    Chunked(Bytes),
    /// A body sent in parts, each when its turn comes.
    Streamed(Vec<(Wait, Vec<u8>)>),
}

impl Shaped {
    /// The body itself, made afresh.
    fn make(&self) -> Body {
        match self {
            Shaped::Fixed(bytes) => Body::from(bytes.clone()),
            Shaped::Chunked(bytes) => {
                let bytes = bytes.clone();
                Body::from_stream(stream::once(async move { Ok::<_, std::io::Error>(bytes) }))
            }
            Shaped::Streamed(chunks) => Body::from_stream(stream::iter(chunks.clone()).then(
                |(wait, chunk)| async move {
                    match wait {
                        Wait::Pause(pause) => tokio::time::sleep(pause).await,
                        Wait::Signal(signal) => signal.notified().await,
                    }
                    Ok::<_, std::io::Error>(Bytes::from(chunk))
                },
            )),
        }
    }
}

/// An upstream's answer, made afresh for every request.
#[derive(Clone, Default)]
pub(crate) struct Reply {
    status: Option<StatusCode>,
    /// A status phrase of the upstream's own, instead of the standard one.
    reason: Option<&'static [u8]>,
    headers: Vec<(HeaderName, HeaderValue)>,
    body: Option<Shaped>,
    /// How long the upstream waits before it answers at all.
    delay: Option<Duration>,
}

impl Reply {
    pub(crate) fn new(status: u16) -> Self {
        Self {
            status: Some(StatusCode::from_u16(status).expect("a status an upstream may send")),
            ..Self::default()
        }
    }

    /// Adds a header; the same name may be added more than once. The name is taken as it
    /// is written, in upper case too: what goes out is for the other side to read.
    pub(crate) fn header(mut self, name: impl AsRef<str>, value: impl AsRef<str>) -> Self {
        let name =
            HeaderName::from_bytes(name.as_ref().as_bytes()).expect("a name a header can carry");
        let value = HeaderValue::from_str(value.as_ref()).expect("a value a header can carry");
        self.headers.push((name, value));
        self
    }

    /// A body of a known length, which goes out with a `Content-Length`.
    pub(crate) fn body(mut self, text: impl Into<Bytes>) -> Self {
        self.body = Some(Shaped::Fixed(text.into()));
        self
    }

    /// A body of no known length, which goes out in chunks.
    pub(crate) fn chunked(mut self, text: impl Into<Bytes>) -> Self {
        self.body = Some(Shaped::Chunked(text.into()));
        self
    }

    /// A body sent in parts, each when its turn comes.
    pub(crate) fn streamed(mut self, chunks: Vec<(Wait, Vec<u8>)>) -> Self {
        self.body = Some(Shaped::Streamed(chunks));
        self
    }

    /// Answers with this status phrase instead of the standard one.
    pub(crate) fn reasoned(mut self, reason: &'static [u8]) -> Self {
        self.reason = Some(reason);
        self
    }

    /// Waits this long before anything of the answer goes out.
    pub(crate) fn delayed(mut self, delay: Duration) -> Self {
        self.delay = Some(delay);
        self
    }
}

type Recorder = Arc<Mutex<Vec<Seen>>>;
type Handler = Arc<dyn Fn(&Seen) -> Reply + Send + Sync>;
/// How many connections a server accepted so far.
type Accepted = Arc<AtomicUsize>;

/// A server on the loopback address that answers however the test says, and writes down
/// every request it got.
pub(crate) struct Upstream {
    pub(crate) port: u16,
    seen: Recorder,
    accepted: Accepted,
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
}

impl Upstream {
    pub(crate) async fn start(handler: impl Fn(&Seen) -> Reply + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind((LOOPBACK, 0))
            .await
            .expect("bind the upstream to the loopback address");
        Self::listen(listener, None, Arc::new(handler))
    }

    /// Serves on `listener`, over TLS when `tls` is given.
    fn listen(listener: TcpListener, tls: Option<TlsAcceptor>, handler: Handler) -> Self {
        let port = listener.local_addr().expect("the server's address").port();
        let (stop, stopped) = oneshot::channel();
        let seen: Recorder = Arc::new(Mutex::new(Vec::new()));
        let accepted = Arc::new(AtomicUsize::new(0));
        let task = tokio::spawn(serve(
            listener,
            tls,
            handler,
            seen.clone(),
            accepted.clone(),
            stopped,
        ));
        Self {
            port,
            seen,
            accepted,
            stop: Some(stop),
            task: Some(task),
        }
    }

    /// `http://127.0.0.1:<port>`, the upstream's address.
    pub(crate) fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// The requests the upstream got since the last look, in the order they arrived.
    pub(crate) fn take(&self) -> Vec<Seen> {
        std::mem::take(&mut *self.seen.lock().expect("the upstream's record"))
    }

    /// How many connections arrived at the upstream, each counted as it was accepted. A
    /// connection counts even if nothing was ever said on it, which is what tells a request
    /// that was made and refused apart from one that was never made at all.
    pub(crate) fn connections(&self) -> usize {
        self.accepted.load(Ordering::SeqCst)
    }

    /// Stops the upstream. Its port is free once this returns.
    pub(crate) async fn close(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for Upstream {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

/// A server on the loopback address that answers over TLS, and in every other way does
/// what [`Upstream`] does. Its certificate was made for these tests and says that its
/// holder is the loopback address; no client trusts it but one that was handed it by
/// [`test_root`].
pub(crate) struct Secured(Upstream);

impl Secured {
    pub(crate) async fn start(handler: impl Fn(&Seen) -> Reply + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind((LOOPBACK, 0))
            .await
            .expect("bind the server to the loopback address");
        Self(Upstream::listen(
            listener,
            Some(acceptor()),
            Arc::new(handler),
        ))
    }

    /// `https://127.0.0.1:<port>`, the server's address.
    pub(crate) fn origin(&self) -> String {
        format!("https://127.0.0.1:{}", self.0.port)
    }

    /// The port the server listens on.
    pub(crate) fn port(&self) -> u16 {
        self.0.port
    }

    /// The requests the server got since the last look, in the order they arrived.
    pub(crate) fn take(&self) -> Vec<Seen> {
        self.0.take()
    }
}

/// The certificate [`Secured`] shows and the key that answers for it, in the form each side
/// of a connection takes them.
struct Identity {
    certificate: CertificateDer<'static>,
    key: PrivateKeyDer<'static>,
}

/// The one [`Identity`] of the process. The server has to show the very certificate that
/// the clients were handed to trust, so there is no making one for each of them.
static IDENTITY: OnceLock<Identity> = OnceLock::new();

/// The certificate [`Secured`] shows and its key, made the first time anything asks for
/// them and kept for as long as the process runs. They are made here and not written into
/// the source: a key kept in a file is what a scan for leaked keys looks for, whatever the
/// key was made for.
fn identity() -> &'static Identity {
    IDENTITY.get_or_init(|| {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .expect("the system's random source to give a P-256 key");
        // The document is what a server is handed later on; the key pair is what signs here.
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .expect("the key that was just made to read back");
        Identity {
            certificate: CertificateDer::from(certificate_for(&key, &rng)),
            key: PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8.as_ref().to_vec())),
        }
    })
}

/// A certificate for `key`'s public key, signed by the key itself, as a test's certificate
/// has no issuer above it. It names its holder `CN=lan-api-test` at the loopback address and
/// nowhere else, and is good from 2020 to 2125, so that no clock finds it out of date. It
/// says nothing more of itself: an extension for basic constraints or for what the key may
/// be used for would be a claim, and there is no need to make one.
fn certificate_for(key: &EcdsaKeyPair, rng: &SystemRandom) -> Vec<u8> {
    let algorithm = signature_algorithm();
    let name = name();
    // What the signature is over, and what it is written after.
    let signed = sequence(&[
        context(0, &[integer(&[2])]),
        integer(&[0x10, 0x00]),
        algorithm.clone(),
        name.clone(),
        validity(),
        name,
        public_key_info(key.public_key().as_ref()),
        extensions(),
    ]);
    let signature = key
        .sign(rng, &signed)
        .expect("sign with the key that was just made");
    sequence(&[
        signed,
        algorithm,
        bit_string(&ecdsa_signature(signature.as_ref())),
    ])
}

/// Takes connections for [`Secured`] with its certificate.
fn acceptor() -> TlsAcceptor {
    let identity = identity();
    // The cryptography is named rather than left to whichever provider the build has one
    // of. Another crate in the workspace turning a second one on would otherwise make
    // this fail at the start of a test that has nothing to do with it.
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("the cryptography with both versions of TLS")
        .with_no_client_auth()
        // A list, as a chain of certificates would be several: this one is a single one.
        // Each server's configuration owns its copy of the key, which is why it is copied.
        .with_single_cert(vec![identity.certificate.clone()], identity.key.clone_key())
        .expect("the test server's TLS configuration");
    TlsAcceptor::from(Arc::new(config))
}

/// The certificate [`Secured`] shows, to hand a client that should trust it. Every other
/// certificate the client trusted before, it still trusts.
pub(crate) fn test_root() -> reqwest::Certificate {
    reqwest::Certificate::from_der(identity().certificate.as_ref()).expect("the test certificate")
}

// The DER the certificate is written in: the tag of each shape it uses, and a function to
// write each. This is the assembly that makes an instance's certificate in `worldbase-lan`
// as well; that one is private to its module, and writes a certificate for a name.
const SEQUENCE: u8 = 0x30;
const SET: u8 = 0x31;
const INTEGER: u8 = 0x02;
const BIT_STRING: u8 = 0x03;
const OCTET_STRING: u8 = 0x04;
const OID: u8 = 0x06;
const UTF8_STRING: u8 = 0x0c;
const UTC_TIME: u8 = 0x17;
const GENERALIZED_TIME: u8 = 0x18;
const EXPLICIT: u8 = 0xa0;
/// An IP address in a list of alternative names: number 7 of the context-specific tags,
/// and primitive as everything in such a list is.
const IP_ADDRESS: u8 = 0x87;

const OID_ECDSA_WITH_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const OID_COMMON_NAME: &[u8] = &[0x55, 0x04, 0x03];
const OID_SUBJECT_ALTERNATIVE_NAME: &[u8] = &[0x55, 0x1d, 0x11];
const OID_EC_PUBLIC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_PRIME256V1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];

/// A tag, then the length of what it holds in the fewest bytes that take it, then that.
/// DER allows the length no other way.
fn tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let length = content.len();
    let mut out = Vec::with_capacity(length + 4);
    out.push(tag);
    if length < 0x80 {
        out.push(length as u8);
    } else if length < 0x100 {
        out.extend_from_slice(&[0x81, length as u8]);
    } else {
        out.extend_from_slice(&[0x82, (length >> 8) as u8, length as u8]);
    }
    out.extend_from_slice(content);
    out
}

fn sequence(parts: &[Vec<u8>]) -> Vec<u8> {
    tlv(SEQUENCE, &parts.concat())
}

fn oid(oid: &[u8]) -> Vec<u8> {
    tlv(OID, oid)
}

fn integer(digits: &[u8]) -> Vec<u8> {
    tlv(INTEGER, digits)
}

/// A positive integer in the one form DER allows: no zero in front of it unless the sign
/// bit needs keeping clear. One that is nothing but zeros is written as a single zero, as
/// it has to be written as something.
fn positive(value: &[u8]) -> Vec<u8> {
    let digits: &[u8] = if let Some(first) = value.iter().position(|&byte| byte != 0) {
        &value[first..]
    } else {
        &[0]
    };
    let mut out = Vec::with_capacity(digits.len() + 1);
    if digits[0] & 0x80 != 0 {
        out.push(0);
    }
    out.extend_from_slice(digits);
    out
}

fn bit_string(bytes: &[u8]) -> Vec<u8> {
    let mut content = Vec::with_capacity(bytes.len() + 1);
    content.push(0);
    content.extend_from_slice(bytes);
    tlv(BIT_STRING, &content)
}

fn octet_string(bytes: &[u8]) -> Vec<u8> {
    tlv(OCTET_STRING, bytes)
}

/// A value of the given number, written as a tag of its own around what it holds: the
/// version of a certificate, and its list of extensions.
fn context(tag: u8, parts: &[Vec<u8>]) -> Vec<u8> {
    tlv(EXPLICIT | tag, &parts.concat())
}

/// `CN=lan-api-test`: the one name, in the issuer and in the subject alike. No client goes
/// by it; the address in the extension is what a certificate is checked against.
fn name() -> Vec<u8> {
    let attribute = sequence(&[oid(OID_COMMON_NAME), tlv(UTF8_STRING, b"lan-api-test")]);
    sequence(&[tlv(SET, &attribute)])
}

/// The signature algorithm, written the same in the two places a certificate names it.
fn signature_algorithm() -> Vec<u8> {
    tlv(SEQUENCE, &oid(OID_ECDSA_WITH_SHA256))
}

/// UTCTime up to 2049 and GeneralizedTime from 2050, as X.509 requires. Fixed, and wide
/// enough that no clock the tests run on is read to write them.
fn validity() -> Vec<u8> {
    sequence(&[
        tlv(UTC_TIME, b"200101000000Z"),
        tlv(GENERALIZED_TIME, b"21251231235959Z"),
    ])
}

fn public_key_info(point: &[u8]) -> Vec<u8> {
    let algorithm = tlv(
        SEQUENCE,
        &[oid(OID_EC_PUBLIC_KEY), oid(OID_PRIME256V1)].concat(),
    );
    sequence(&[algorithm, bit_string(point)])
}

/// The one extension: the names the holder answers for, which is the loopback address and
/// nothing else. A client checks a certificate against this list and not against the
/// subject, so without it the certificate would do for no address at all.
fn extensions() -> Vec<u8> {
    let names = sequence(&[tlv(IP_ADDRESS, &std::net::Ipv4Addr::LOCALHOST.octets())]);
    let extension = sequence(&[oid(OID_SUBJECT_ALTERNATIVE_NAME), octet_string(&names)]);
    context(3, &[sequence(&[extension])])
}

/// An ECDSA signature as `ring` gives it, `r` and `s` in 32 bytes each, in the DER a
/// certificate carries it in: the two as integers of their own, in a sequence.
fn ecdsa_signature(signature: &[u8]) -> Vec<u8> {
    let (r, s) = signature.split_at(signature.len() / 2);
    sequence(&[integer(&positive(r)), integer(&positive(s))])
}

async fn serve(
    listener: TcpListener,
    tls: Option<TlsAcceptor>,
    handler: Handler,
    seen: Recorder,
    accepted: Accepted,
    mut stopped: oneshot::Receiver<()>,
) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = &mut stopped => break,
            arrived = listener.accept() => match arrived {
                Ok((stream, _)) => {
                    accepted.fetch_add(1, Ordering::SeqCst);
                    let handler = handler.clone();
                    let seen = seen.clone();
                    let tls = tls.clone();
                    connections.spawn(connected(stream, tls, handler, seen));
                }
                // An accept that failed says nothing about the next one.
                Err(_) => tokio::time::sleep(Duration::from_millis(5)).await,
            }
        }
    }
    // The listener goes first, so nothing more arrives while the connections are let go.
    drop(listener);
    connections.shutdown().await;
}

/// Serves one connection that arrived.
async fn connected(stream: TcpStream, tls: Option<TlsAcceptor>, handler: Handler, seen: Recorder) {
    let Some(tls) = tls else {
        return talk(stream, handler, seen).await;
    };
    // A handshake the other end broke off is the end of that connection, and no more.
    if let Ok(stream) = tls.accept(stream).await {
        talk(stream, handler, seen).await;
    }
}

/// Answers the requests of one connection until the other end is done with it.
async fn talk<S>(stream: S, handler: Handler, seen: Recorder)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let service = service_fn(move |request: Request<Incoming>| {
        let handler = handler.clone();
        let seen = seen.clone();
        async move { Ok::<_, Infallible>(answer(request.map(Body::new), handler, seen).await) }
    });
    // A connection the other end dropped is an ordinary way for one to end.
    let _ = http1::Builder::new()
        .keep_alive(true)
        .serve_connection(TokioIo::new(stream), service)
        .await;
}

async fn answer(request: Request<Body>, handler: Handler, seen: Recorder) -> Response<Body> {
    // The whole request is in before the test's handler sees it, body included.
    let (parts, body) = request.into_parts();
    let mut bytes = BytesMut::new();
    let mut chunks = body.into_data_stream();
    while let Some(chunk) = chunks.next().await {
        if let Ok(chunk) = chunk {
            bytes.extend_from_slice(&chunk);
        }
    }
    let arrived = Seen {
        method: parts.method,
        version: parts.version,
        target: parts
            .uri
            .path_and_query()
            .map(|value| value.as_str().to_owned())
            .unwrap_or_default(),
        headers: parts.headers,
        body: bytes.freeze(),
    };
    let reply = handler(&arrived);
    seen.lock().expect("the upstream's record").push(arrived);
    if let Some(delay) = reply.delay {
        tokio::time::sleep(delay).await;
    }
    let mut response = Response::new(reply.body.as_ref().map_or_else(Body::empty, Shaped::make));
    *response.status_mut() = reply.status.unwrap_or(StatusCode::OK);
    for (name, value) in reply.headers {
        response.headers_mut().append(name, value);
    }
    if let Some(reason) = reply.reason {
        response
            .extensions_mut()
            .insert(hyper::ext::ReasonPhrase::from_static(reason));
    }
    response
}

/// A listener on the loopback address that reads a request to its end and then answers
/// with the same words, exactly as they are written here. It is for an answer with the
/// head a test writes by hand, which [`Upstream`] cannot give (it names the connection in
/// every answer), and for words that are not HTTP at all.
///
/// The request is read first, so that the answer never comes before the request did. An
/// upstream that speaks before it is asked for cannot be told apart, on this side, from
/// one that hangs up: the client library only says what went wrong with an answer when
/// the request had been sent.
pub(crate) struct Scripted {
    pub(crate) port: u16,
    task: Option<JoinHandle<()>>,
}

impl Scripted {
    /// `speech` is all it says in answer to a request. With `keep` the connection stays
    /// open for the next request; without it, the connection is shut after the answer.
    pub(crate) async fn start(speech: &'static [u8], keep: bool) -> Self {
        let listener = TcpListener::bind((LOOPBACK, 0))
            .await
            .expect("bind the listener to the loopback address");
        let port = listener
            .local_addr()
            .expect("the listener's address")
            .port();
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(answer_as_written(stream, speech, keep));
            }
        });
        Self {
            port,
            task: Some(task),
        }
    }
}

impl Drop for Scripted {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

async fn answer_as_written(mut stream: TcpStream, speech: &'static [u8], keep: bool) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        // Nothing of a request is looked at. It is read to its end, and no further: the
        // head, and the body whose length the head names.
        let mut end = usize::MAX;
        while buffer.len() < end {
            if end == usize::MAX {
                if let Some(head_end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buffer[..head_end]).to_ascii_lowercase();
                    let length = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    end = head_end + 4 + length;
                    continue;
                }
            }
            match stream.read(&mut chunk).await {
                // A connection closed from the other end before the request was whole.
                Ok(0) | Err(_) => return,
                Ok(count) => buffer.extend_from_slice(&chunk[..count]),
            }
        }
        buffer.clear();
        if stream.write_all(speech).await.is_err() {
            return;
        }
        if !keep {
            let _ = stream.shutdown().await;
            return;
        }
    }
}

/// A port on the loopback address that nothing listens on: one that was just released.
pub(crate) fn closed_port() -> u16 {
    std::net::TcpListener::bind((LOOPBACK, 0))
        .expect("bind a listener to release again")
        .local_addr()
        .expect("its address")
        .port()
}

/// A port on the loopback address that something else owns for as long as this lives.
pub(crate) struct Occupied(std::net::TcpListener);

impl Occupied {
    pub(crate) fn new() -> Self {
        Self(
            std::net::TcpListener::bind((LOOPBACK, 0))
                .expect("bind a listener on the loopback address"),
        )
    }

    pub(crate) fn port(&self) -> u16 {
        self.0.local_addr().expect("its address").port()
    }
}

/// A response read off the socket as it came, with no client in between.
#[derive(Debug)]
pub(crate) struct RawReply {
    /// The status line without its end.
    pub line: String,
    pub status: u16,
    /// The headers as they were written, in order and with repeats kept.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl RawReply {
    /// The first value of a header, by its lower-cased name.
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(other, _)| other == name)
            .map(|(_, value)| value.as_str())
    }

    /// Every value of a header, by its lower-cased name.
    pub(crate) fn header_values(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(other, _)| other == name)
            .map(|(_, value)| value.as_str())
            .collect()
    }

    pub(crate) fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// An open connection to a port on the loopback address, reading one answer at a time.
pub(crate) struct Feed {
    stream: TcpStream,
    buffer: Vec<u8>,
}

impl Feed {
    pub(crate) async fn connect(port: u16) -> Self {
        let stream = TcpStream::connect((LOOPBACK, port))
            .await
            .expect("connect on the loopback address");
        Self {
            stream,
            buffer: Vec::new(),
        }
    }

    /// Sends bytes. A connection the other end has closed is not an error here: the test
    /// is about what it can read afterwards.
    pub(crate) async fn send(&mut self, bytes: &[u8]) {
        let _ = self.stream.write_all(bytes).await;
    }

    /// Reads one answer. `has_body` says whether the answer can have a body at all: a
    /// `HEAD`'s cannot, whatever its headers say.
    pub(crate) async fn read(&mut self, has_body: bool) -> RawReply {
        tokio::time::timeout(WAIT, read_answer(self, has_body))
            .await
            .expect("an answer came in time")
    }

    /// Whether the other end is done with the connection: it ended, or was reset, with
    /// nothing left unread here. Waits up to `wait` for it; false when the other end is
    /// still holding it, or when more arrived since the last answer was read.
    pub(crate) async fn closed(&mut self, wait: Duration) -> bool {
        if !self.buffer.is_empty() {
            return false;
        }
        let mut chunk = [0u8; 16 * 1024];
        match tokio::time::timeout(wait, self.stream.read(&mut chunk)).await {
            Ok(Ok(0)) => true,
            Ok(Ok(count)) => {
                // Kept, so that a test that expected nothing and got something can read it.
                self.buffer.extend_from_slice(&chunk[..count]);
                false
            }
            // A reset is the other end closing the connection as well.
            Ok(Err(_)) => true,
            // Nothing happened: the other end is holding it.
            Err(_) => false,
        }
    }

    /// The next line without its end. At the end of the stream it is what was left.
    async fn line(&mut self) -> Vec<u8> {
        loop {
            if let Some(end) = self.buffer.windows(2).position(|pair| pair == b"\r\n") {
                let line: Vec<u8> = self.buffer.drain(..end + 2).collect();
                return line[..end].to_vec();
            }
            if !self.pull().await {
                return std::mem::take(&mut self.buffer);
            }
        }
    }

    /// The next `length` bytes, or what is left of the stream if it ends first.
    async fn take(&mut self, length: usize) -> Vec<u8> {
        while self.buffer.len() < length {
            if !self.pull().await {
                break;
            }
        }
        let length = length.min(self.buffer.len());
        self.buffer.drain(..length).collect()
    }

    /// Everything there is to the end of the stream.
    async fn rest(&mut self) -> Vec<u8> {
        while self.pull().await {}
        std::mem::take(&mut self.buffer)
    }

    /// Reads more into the buffer; false when the stream has ended.
    async fn pull(&mut self) -> bool {
        let mut chunk = [0u8; 16 * 1024];
        let count = self
            .stream
            .read(&mut chunk)
            .await
            .expect("read from the connection");
        self.buffer.extend_from_slice(&chunk[..count]);
        count > 0
    }
}

/// A body sent in chunks, decoded.
async fn read_chunked(feed: &mut Feed) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let size = String::from_utf8_lossy(&feed.line().await).into_owned();
        let size =
            usize::from_str_radix(size.split(';').next().unwrap_or("0").trim(), 16).unwrap_or(0);
        if size == 0 {
            break;
        }
        out.extend(feed.take(size).await);
        feed.line().await;
    }
    // The trailer ends with an empty line, which is the whole of it when there is none.
    while !feed.line().await.is_empty() {}
    out
}

async fn read_answer(feed: &mut Feed, has_body: bool) -> RawReply {
    let line = String::from_utf8_lossy(&feed.line().await).into_owned();
    let mut headers = Vec::new();
    loop {
        let text = String::from_utf8_lossy(&feed.line().await).into_owned();
        if text.is_empty() {
            break;
        }
        let (name, value) = text.split_once(':').unwrap_or((text.as_str(), ""));
        headers.push((name.to_ascii_lowercase(), value.trim().to_owned()));
    }
    let status = line
        .split(' ')
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    let is_chunked = headers.iter().any(|(name, value)| {
        name == "transfer-encoding" && value.to_ascii_lowercase().contains("chunked")
    });
    let length = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse::<usize>().ok());
    let body = match (has_body, is_chunked, length) {
        (false, _, _) => Vec::new(),
        (true, true, _) => read_chunked(feed).await,
        (true, false, Some(length)) => feed.take(length).await,
        (true, false, None) => feed.rest().await,
    };
    RawReply {
        line,
        status,
        headers,
        body,
    }
}

/// A request written out as bytes, to send exactly as it is: a path with characters a
/// client of its own would tidy up, headers twice over, an `HTTP/1.0` request line.
#[derive(Debug)]
pub(crate) struct RawRequest {
    port: u16,
    method: &'static str,
    target: String,
    version: &'static str,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl RawRequest {
    /// An `HTTP/1.1` `GET` for `target` on the interface at `port`.
    pub(crate) fn new(port: u16) -> Self {
        Self {
            port,
            method: "GET",
            target: "/".to_owned(),
            version: "HTTP/1.1",
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    pub(crate) fn method(mut self, method: &'static str, target: impl Into<String>) -> Self {
        self.method = method;
        self.target = target.into();
        self
    }

    pub(crate) fn get(self, target: impl Into<String>) -> Self {
        self.method("GET", target)
    }

    pub(crate) fn head(self, target: impl Into<String>) -> Self {
        self.method("HEAD", target)
    }

    pub(crate) fn post(self, target: impl Into<String>) -> Self {
        self.method("POST", target)
    }

    pub(crate) fn put(self, target: impl Into<String>) -> Self {
        self.method("PUT", target)
    }

    /// Adds a header under the name as it is written. `Host` and `Connection` are added by
    /// the request itself unless a header here names them.
    pub(crate) fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    pub(crate) fn body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = body.into();
        self
    }

    /// Asks with `HTTP/1.0` in the request line.
    pub(crate) fn http10(mut self) -> Self {
        self.version = "HTTP/1.0";
        self
    }

    pub(crate) fn bytes(&self) -> Vec<u8> {
        let mut out = String::new();
        out.push_str(&format!(
            "{} {} {}\r\n",
            self.method, self.target, self.version
        ));
        let named = |name: &str| {
            self.headers
                .iter()
                .any(|(other, _)| other.eq_ignore_ascii_case(name))
        };
        if !named("host") {
            out.push_str(&format!("Host: 127.0.0.1:{}\r\n", self.port));
        }
        for (name, value) in &self.headers {
            out.push_str(&format!("{name}: {value}\r\n"));
        }
        if !named("connection") {
            out.push_str("Connection: close\r\n");
        }
        if !self.body.is_empty() && !named("content-length") && !named("transfer-encoding") {
            out.push_str(&format!("Content-Length: {}\r\n", self.body.len()));
        }
        out.push_str("\r\n");
        let mut bytes = out.into_bytes();
        bytes.extend_from_slice(&self.body);
        bytes
    }

    /// Sends it on a connection of its own and reads the answer. `has_body` says whether
    /// the answer can have a body: a `HEAD`'s cannot.
    pub(crate) async fn send(&self, has_body: bool) -> RawReply {
        let mut feed = Feed::connect(self.port).await;
        self.send_on(&mut feed, has_body).await
    }

    /// Sends it on a connection that is open and reads the answer.
    pub(crate) async fn send_on(&self, feed: &mut Feed, has_body: bool) -> RawReply {
        feed.send(&self.bytes()).await;
        feed.read(has_body).await
    }
}
