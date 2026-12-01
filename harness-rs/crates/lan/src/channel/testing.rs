//! What the tests of the channel have in common. Compiled for the tests only,
//! and used by none but the channel's.
//!
//! Everything here listens on `127.0.0.1` on whatever port the system gives,
//! and puts what it writes on disk under the directory this work keeps its
//! temporary files in.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, HandshakeKind, SignatureScheme};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_rustls::client::TlsStream;
use tokio_rustls::server::TlsStream as ServerStream;
use tokio_rustls::TlsAcceptor;

use super::api::{BoxFuture, PeerHandler, PeerRequest, PeerResponse};
use super::identity::TlsIdentity;
use super::service::{Channel, StartOptions};
use crate::{DiscoveredPeer, DiscoveryService};

/// How long a test waits for something that should have happened already. A
/// test that waits this long has failed; it must not wait for the channel's
/// own timeouts, which are longer.
pub const SOON: Duration = Duration::from_secs(10);

/// A directory of one test's own, gone when the last of those that hold it
/// are gone.
#[derive(Clone)]
pub struct Scratch(Arc<ScratchDirectory>);

struct ScratchDirectory {
    path: PathBuf,
}

impl Scratch {
    pub fn new(tag: &str) -> Self {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        // This checkout keeps what is temporary under `.fangyang`. One that has no such directory, a clean clone or a build machine, has nowhere else to put it than the system's.
        let root = if repository.join(".fangyang").is_dir() {
            repository.join(".fangyang/scratch/lan-wire/tests")
        } else {
            std::env::temp_dir().join("worldbase-lan-tests")
        };
        std::fs::create_dir_all(&root).unwrap_or_else(|error| {
            panic!(
                "the tests' directory {} could not be made: {error}",
                root.display()
            )
        });
        let path = root.join(format!(
            "{tag}-{}-{}",
            std::process::id(),
            COUNT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap_or_else(|error| {
            panic!(
                "the test's directory {} could not be made: {error}",
                path.display()
            )
        });
        Self(Arc::new(ScratchDirectory { path }))
    }

    /// The directory.
    pub fn path(&self) -> &Path {
        &self.0.path
    }

    /// Somewhere under it.
    pub fn join(&self, name: &str) -> PathBuf {
        self.0.path.join(name)
    }
}

impl Drop for ScratchDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// A channel with somewhere to keep its files, before it is started.
#[derive(Clone)]
pub struct Harness {
    pub discovery: Arc<DiscoveryService>,
    pub channel: Arc<Channel>,
    pub id: String,
    /// The channel's data directory.
    pub dir: PathBuf,
    // Last, and so gone after the channel is: a channel let go of without a
    // stop writes its record as it goes, which would make the directory
    // again the moment after it was removed.
    _scratch: Scratch,
}

/// A channel that is listening.
pub struct Running {
    /// The channel and where it keeps its files.
    pub harness: Harness,
    /// Where it is reached, `127.0.0.1` and the port the system gave.
    pub address: SocketAddr,
}

impl Running {
    /// Where the channel is reached.
    pub fn url(&self) -> String {
        url_of(self.address)
    }
}

/// `https://127.0.0.1:<port>`.
pub fn url_of(address: SocketAddr) -> String {
    format!("https://127.0.0.1:{}", address.port())
}

/// To start on `127.0.0.1` on any free port, with every limit at its default.
pub fn options(dir: impl Into<PathBuf>, id: &str) -> StartOptions {
    StartOptions {
        port: 0,
        bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
        data_dir: dir.into(),
        instance_id: id.to_string(),
        handshake_timeout: None,
        header_timeout: None,
        request_timeout: None,
        max_connections: None,
    }
}

impl Harness {
    /// A channel for the instance `id`, with a place of its own for its files.
    pub fn new(tag: &str, id: &str) -> Self {
        let scratch = Scratch::new(tag);
        let dir = scratch.join("data");
        let discovery = Arc::new(DiscoveryService::new());
        let channel = Arc::new(Channel::new(discovery.clone()));
        Self {
            discovery,
            channel,
            id: id.to_string(),
            dir,
            _scratch: scratch,
        }
    }

    /// [`options`] for this harness.
    pub fn options(&self) -> StartOptions {
        options(&self.dir, &self.id)
    }

    /// [`Harness::options`] with `adjust` said over it.
    pub fn options_with(&self, adjust: impl FnOnce(&mut StartOptions)) -> StartOptions {
        let mut options = self.options();
        adjust(&mut options);
        options
    }

    /// Start, and fail the test unless it listens.
    pub async fn start_with(&self, adjust: impl FnOnce(&mut StartOptions)) -> Running {
        let status = self.channel.start(self.options_with(adjust)).await;
        assert!(status.listening, "the channel did not start: {status:?}");
        assert_ne!(status.port, 0);
        Running {
            harness: self.clone(),
            address: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), status.port),
        }
    }
}

/// A harness whose channel is listening.
pub async fn started(tag: &str, id: &str) -> Running {
    let harness = Harness::new(tag, id);
    harness.start_with(|_| {}).await
}

/// A handler that answers every request with the request itself, as JSON.
pub fn echo_handler() -> PeerHandler {
    counting_echo().0
}

/// [`echo_handler`], and how many requests it has had.
pub fn counting_echo() -> (PeerHandler, Arc<AtomicUsize>) {
    let requests = Arc::new(AtomicUsize::new(0));
    let counted = requests.clone();
    let handler: PeerHandler = Arc::new(move |request: PeerRequest| {
        let counted = counted.clone();
        let future: BoxFuture<'static, Result<PeerResponse, super::LanError>> =
            Box::pin(async move {
                counted.fetch_add(1, Ordering::SeqCst);
                let body = serde_json::to_value(&request).expect("a request is JSON");
                Ok(PeerResponse { status: 200, body })
            });
        future
    });
    (handler, requests)
}

/// A peer as though it had just announced itself, with nothing in its
/// announcement but what is given.
pub fn peer(id: &str, base_url: &str, certificate: &str, last_seen_at: &str) -> DiscoveredPeer {
    DiscoveredPeer {
        instance_id: id.to_string(),
        display_name: id.to_string(),
        role: String::new(),
        avatar: String::new(),
        background: String::new(),
        tags: Vec::new(),
        base_url: base_url.to_string(),
        app_version: "1.7.6".to_string(),
        hostname: "test".to_string(),
        capabilities: Vec::new(),
        certificate: certificate.to_string(),
        groups: Vec::new(),
        address: "127.0.0.1".to_string(),
        last_seen_at: last_seen_at.to_string(),
        online: true,
        link: None,
    }
}

// ---- Speaking to the server without the channel's client -------------------

/// Takes whatever certificate the other side shows: the tests of the server
/// are not about whether it is trusted.
#[derive(Debug)]
struct AcceptAny {
    algorithms: rustls::crypto::WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for AcceptAny {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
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

/// A TLS configuration that is the channel's client's in every way but one:
/// it does not judge the server's certificate. With an identity it shows that
/// one, without it shows none.
pub fn trusting_config(identity: Option<&TlsIdentity>) -> rustls::ClientConfig {
    trusting_config_speaking(
        identity,
        &[&rustls::version::TLS12, &rustls::version::TLS13],
    )
}

/// [`trusting_config`], offering no version of TLS but `versions`.
pub fn trusting_config_speaking(
    identity: Option<&TlsIdentity>,
    versions: &[&'static rustls::SupportedProtocolVersion],
) -> rustls::ClientConfig {
    let verifier = Arc::new(AcceptAny {
        algorithms: super::provider().signature_verification_algorithms,
    });
    let builder = rustls::ClientConfig::builder_with_provider(super::provider())
        .with_protocol_versions(versions)
        .expect("the protocol versions the channel allows");
    let mut config = match identity {
        Some(identity) => {
            let (certificate, private_key) = identity.tls_pair();
            builder
                .dangerous()
                .with_custom_certificate_verifier(verifier)
                .with_client_auth_cert(certificate, private_key)
                .expect("this instance's own certificate and key")
        }
        None => builder
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth(),
    };
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config
}

/// The channel client's configuration with `certificate` shown in place of
/// `identity`'s own, and signed for with `identity`'s key: the key still
/// answers for the certificate, which is all the handshake checks. For a
/// certificate that was made right and then changed.
pub fn config_showing(identity: &TlsIdentity, certificate: Vec<u8>) -> rustls::ClientConfig {
    let verifier = Arc::new(AcceptAny {
        algorithms: super::provider().signature_verification_algorithms,
    });
    let (_, private_key) = identity.tls_pair();
    let builder = rustls::ClientConfig::builder_with_provider(super::provider())
        .with_safe_default_protocol_versions()
        .expect("the protocol versions the channel allows");
    let mut config = builder
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_client_auth_cert(vec![CertificateDer::from(certificate)], private_key)
        .expect("the certificate and the key");
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config
}

/// A TLS connection to `address` with `config`, or why there could not be
/// one: the handshake included, so that a server that lets go of a connection
/// in the middle of one is seen doing it.
pub async fn try_connect(
    config: Arc<rustls::ClientConfig>,
    address: SocketAddr,
) -> std::io::Result<TlsStream<TcpStream>> {
    let stream = TcpStream::connect(address)
        .await
        .unwrap_or_else(|error| panic!("connect to {}: {error}", url_of(address)));
    stream.set_nodelay(true).expect("nodelay");
    let name = ServerName::try_from("127.0.0.1").expect("a name for the loopback address");
    tokio_rustls::TlsConnector::from(config)
        .connect(name, stream)
        .await
}

/// A connection to the server that speaks HTTP/1.1 itself, so that a test can
/// say exactly what it wants said and read exactly what comes back.
pub struct RawClient {
    stream: TlsStream<TcpStream>,
}

impl RawClient {
    /// Connected, the handshake done. Shows `identity` if there is one, and
    /// nothing if not. Keeps no session to resume a later connection from.
    pub async fn connect(address: SocketAddr, identity: Option<&TlsIdentity>) -> Self {
        let mut config = trusting_config(identity);
        config.resumption = rustls::client::Resumption::disabled();
        Self::connect_with(Arc::new(config), address).await.0
    }

    /// Connected with `config`, and whether the handshake was a resumed one.
    pub async fn connect_with(
        config: Arc<rustls::ClientConfig>,
        address: SocketAddr,
    ) -> (Self, bool) {
        let stream = try_connect(config, address)
            .await
            .unwrap_or_else(|error| panic!("handshake with the server under test: {error}"));
        // Said by the kind of handshake, since rustls keeps no other way to ask.
        let resumed = stream.get_ref().1.handshake_kind() == Some(HandshakeKind::Resumed);
        (Self { stream }, resumed)
    }

    /// Say `request` and read the reply, the writing side left open for
    /// another on the same connection.
    pub async fn ask(&mut self, request: &[u8]) -> Reply {
        self.say(request).await;
        self.reply().await
    }

    /// Say `request` and read no more than the head of the reply: for a
    /// method whose reply has no body, or a test that reads the rest itself.
    pub async fn ask_head(&mut self, request: &[u8]) -> Reply {
        self.say(request).await;
        read_head(&mut self.stream).await
    }

    /// A whole reply to what was said with [`RawClient::say`].
    pub async fn reply(&mut self) -> Reply {
        read_reply(&mut self.stream).await
    }

    /// Write, and fail the test if it cannot all be written.
    ///
    /// Flushed as well: the runtime's `write_all` ends once every byte was
    /// taken, and a TLS layer takes bytes it has not yet put on the socket. A
    /// request left short that way never arrives, and the server waits for
    /// the rest until it gives up.
    pub async fn say(&mut self, bytes: &[u8]) {
        let said = async {
            self.stream.write_all(bytes).await?;
            self.stream.flush().await
        }
        .await;
        if let Err(error) = said {
            panic!("write to the server: {error}");
        }
    }

    /// Say nothing more: the writing side is closed.
    pub async fn finish(&mut self) {
        let _ = self.stream.shutdown().await;
    }

    /// Say `request`, close the writing side, and read all that comes back.
    pub async fn exchange(&mut self, request: &[u8]) -> Reply {
        self.say(request).await;
        self.finish().await;
        read_reply(&mut self.stream).await
    }

    /// All that comes back until the server closes, within `within`. The
    /// test fails unless the server closes, and unless it closes without a
    /// word more than what was read.
    pub async fn rest(&mut self, within: Duration) -> Vec<u8> {
        let mut bytes = Vec::new();
        let read = tokio::time::timeout(within, self.stream.read_to_end(&mut bytes))
            .await
            .unwrap_or_else(|_| panic!("the server did not close within {within:?}"));
        // Closed the abrupt way, by a reset, is closed all the same: what was said before it has been read.
        let _ = read;
        bytes
    }

    /// The two halves of the connection apart, for a test that writes with
    /// one and reads with the other.
    pub fn split(
        self,
    ) -> (
        ReadHalf<TlsStream<TcpStream>>,
        WriteHalf<TlsStream<TcpStream>>,
    ) {
        tokio::io::split(self.stream)
    }

    /// The stream itself.
    pub fn into_stream(self) -> TlsStream<TcpStream> {
        self.stream
    }

    /// Around a stream that was connected by [`try_connect`].
    pub fn from_stream(stream: TlsStream<TcpStream>) -> Self {
        Self { stream }
    }
}

/// An HTTP/1.1 reply as it came.
#[derive(Debug, Clone)]
pub struct Reply {
    pub status: u16,
    /// `(name, value)` with the name in lower case, in the order they came.
    pub headers: Vec<(String, String)>,
    /// The body as it came, without the chunking.
    pub body: Vec<u8>,
}

impl Reply {
    /// The last value of a header.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .rev()
            .find(|(found, _)| found == name)
            .map(|(_, value)| value.as_str())
    }

    /// The body as text.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// The body as JSON, and it has to be some.
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|error| panic!("the body is not JSON ({error}): {:?}", self.text()))
    }
}

/// The status line and the headers of a reply, as far as the blank line.
pub async fn read_head(reader: &mut (impl AsyncRead + Unpin)) -> Reply {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = reader.read(&mut byte).await;
        match read {
            Ok(0) | Err(_) => break,
            Ok(_) => head.push(byte[0]),
        }
        if head.ends_with(b"\r\n\r\n") {
            break;
        }
        assert!(head.len() < 64 * 1024, "no end to the head: {head:?}");
    }
    let end = head
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap_or(head.len());
    let text = String::from_utf8_lossy(&head[..end]).into_owned();
    let mut lines = text.split("\r\n");
    let status = lines
        .next()
        .and_then(|first| first.split(' ').nth(1))
        .and_then(|status| status.parse().ok())
        .unwrap_or_else(|| panic!("not a status line: {text:?}"));
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    Reply {
        status,
        headers,
        body: Vec::new(),
    }
}

/// A whole reply: the head, then the body by the length it says, by its
/// chunks, or to the end of the connection.
pub async fn read_reply(reader: &mut (impl AsyncRead + Unpin)) -> Reply {
    let mut reply = read_head(reader).await;
    let length = reply
        .header("content-length")
        .and_then(|length| length.parse::<usize>().ok());
    let chunked = reply
        .header("transfer-encoding")
        .is_some_and(|encoding| encoding.to_ascii_lowercase().contains("chunked"));
    let mut body = Vec::new();
    if let Some(length) = length {
        reader
            .take(length as u64)
            .read_to_end(&mut body)
            .await
            .expect("read the body");
    } else if chunked {
        loop {
            let mut line = Vec::new();
            let mut byte = [0u8; 1];
            loop {
                match reader.read(&mut byte).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) if byte[0] == b'\n' => break,
                    Ok(_) => line.push(byte[0]),
                }
            }
            let size =
                usize::from_str_radix(String::from_utf8_lossy(&line).trim(), 16).unwrap_or(0);
            if size == 0 {
                break;
            }
            let mut chunk = vec![0u8; size];
            reader.read_exact(&mut chunk).await.expect("read a chunk");
            body.extend_from_slice(&chunk);
        }
    } else {
        reader
            .read_to_end(&mut body)
            .await
            .expect("read to the end");
    }
    reply.body = body;
    reply
}

/// A `GET` request for `path`, with nothing after the head.
pub fn get(path: &str) -> Vec<u8> {
    format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").into_bytes()
}

/// A `POST` request for `path` with a body of `length` bytes to follow, under
/// whatever `headers` say, each on its own line.
pub fn post(path: &str, length: usize, headers: &str) -> Vec<u8> {
    format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {length}\r\n{headers}\r\n"
    )
    .into_bytes()
}

// ---- Other servers, for the tests of the client -----------------------------

/// What a test's server does with a connection once the handshake is done.
pub type OnConnection =
    Arc<dyn Fn(ServerStream<TcpStream>) -> BoxFuture<'static, ()> + Send + Sync>;

/// A server with the channel's TLS configuration and none of its HTTP: a test
/// says what each connection gets. Listening on `127.0.0.1` on any free port,
/// proving itself with whichever identity it is [`shown`](Scripted::show) at
/// the moment a connection comes, until the test's runtime is. Where it is
/// reached.
async fn tls_listener(shown: Arc<Mutex<TlsIdentity>>, on_connection: OnConnection) -> SocketAddr {
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .await
        .expect("listen for the test");
    let address = listener.local_addr().expect("where it listens");
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let shown = shown.clone();
                    let on_connection = on_connection.clone();
                    tokio::spawn(async move {
                        // Asked of for every connection, and not once for the server: whoever it says it is can change while it listens.
                        let identity = shown
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .clone();
                        let tls = super::server::config(&identity).expect("the server's TLS");
                        let Ok(stream) = TlsAcceptor::from(Arc::new(tls)).accept(stream).await
                        else {
                            return;
                        };
                        on_connection(stream).await;
                    });
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        }
    });
    address
}

/// What a [`Scripted`] server does with a request once it has heard it.
#[derive(Clone)]
enum Reaction {
    /// Says this, whole, and closes the writing side.
    Says(Arc<str>),
    /// Says this, whole, and goes on hearing the same connection: as a server
    /// does that keeps a connection for whoever keeps using it.
    Keeps(Arc<str>),
    /// Says this, and then pieces that never end, as fast as the other side
    /// takes them, until it lets go of the connection.
    Endless { head: Arc<str>, piece: usize },
    /// Hears each request and says nothing: a service that was handed the
    /// request and never came back with an answer.
    Deaf,
}

/// A server with the channel's TLS configuration and none of its HTTP: it
/// notes every request it is given, after decryption, and answers each one
/// as it was told. Showing the certificate of an instance it is not, it is
/// the impostor the tests of the client send to. It listens until the test's
/// runtime is over.
///
/// A connection on which nothing is said, as one that asks only who is there,
/// is noted as a request with nothing in it, and the handshake that let it in
/// is counted: a test can tell what was asked of it and how.
pub struct Scripted {
    /// Where it is reached.
    pub address: SocketAddr,
    /// Whose certificate it proves itself with, changeable while it listens.
    shown: Arc<Mutex<TlsIdentity>>,
    kept: Kept,
}

/// What a [`Scripted`] server keeps of what it was asked and what it said,
/// shared with every connection it takes.
#[derive(Clone, Default)]
struct Kept {
    asked: Arc<Mutex<Vec<String>>>,
    received: Arc<AtomicUsize>,
    /// How many connections have completed a handshake with it.
    handshakes: Arc<AtomicUsize>,
    /// How many bytes it has said past the head of an answer that never ends.
    said: Arc<AtomicUsize>,
    /// Set once such an answer is over, because the other side let go.
    settled: Arc<AtomicBool>,
}

impl Kept {
    fn asked(&self) -> Vec<String> {
        self.asked
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

impl Scripted {
    /// Answering every request with `reply`, said whole: an HTTP reply, head
    /// and body.
    pub async fn answering(identity: &TlsIdentity, reply: impl Into<Arc<str>>) -> Self {
        Self::start(identity, Reaction::Says(reply.into())).await
    }

    /// Answering every request with `reply`, said whole, and keeping the
    /// connection for the next one: whoever holds it can send again on it
    /// without a handshake.
    pub async fn keeping(identity: &TlsIdentity, reply: impl Into<Arc<str>>) -> Self {
        Self::start(identity, Reaction::Keeps(reply.into())).await
    }

    /// Answering every request with `head`, the head of a reply whose body is
    /// in chunks, and then with pieces of `piece` bytes that never end.
    pub async fn endless(identity: &TlsIdentity, head: &str, piece: usize) -> Self {
        Self::start(
            identity,
            Reaction::Endless {
                head: Arc::from(head),
                piece,
            },
        )
        .await
    }

    /// Hearing every request and answering none: the request is noted, and
    /// the connection is held until the other end lets go of it. A handshake
    /// with it counts as one, and the request is in what it was asked.
    pub async fn deaf(identity: &TlsIdentity) -> Self {
        Self::start(identity, Reaction::Deaf).await
    }

    async fn start(identity: &TlsIdentity, reaction: Reaction) -> Self {
        let kept = Kept::default();
        let on_connection: OnConnection = {
            let kept = kept.clone();
            Arc::new(move |mut stream| {
                let kept = kept.clone();
                let reaction = reaction.clone();
                Box::pin(async move {
                    // Called only once the handshake is done.
                    kept.handshakes.fetch_add(1, Ordering::SeqCst);
                    let mut answered = false;
                    loop {
                        let request = hear(&mut stream).await;
                        // A connection let go of once it was answered is over, and nothing new. One let go of before a word was said on it, as one that asked only who is there, is a request with nothing in it.
                        if request.is_empty() && answered {
                            break;
                        }
                        kept.received.fetch_add(request.len(), Ordering::SeqCst);
                        kept.asked
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .push(String::from_utf8_lossy(&request).into_owned());
                        match &reaction {
                            Reaction::Says(reply) => {
                                say(&mut stream, reply.as_bytes()).await;
                                break;
                            }
                            Reaction::Keeps(reply) => {
                                // Heard to the end and answered: the connection is kept for what may come on it. Closed already, or closed by the other side while the answer went out, it is over.
                                answered =
                                    !request.is_empty() && say(&mut stream, reply.as_bytes()).await;
                                if !answered {
                                    break;
                                }
                            }
                            Reaction::Endless { head, piece } => {
                                let piece = *piece;
                                say(&mut stream, head.as_bytes()).await;
                                let mut frame = format!("{piece:x}\r\n").into_bytes();
                                frame.extend_from_slice(&vec![b'x'; piece]);
                                frame.extend_from_slice(b"\r\n");
                                // Writing comes to nothing once the other side has
                                // let go, and that is how this ends.
                                while say(&mut stream, &frame).await {
                                    kept.said.fetch_add(frame.len(), Ordering::SeqCst);
                                }
                                kept.settled.store(true, Ordering::SeqCst);
                                break;
                            }
                            Reaction::Deaf => {
                                // Heard, and that is all that is done. Held until the other end gives the connection up, which is how the answer's never coming is made to last as long as that end waits.
                                if !request.is_empty() {
                                    let mut byte = [0u8; 1];
                                    let _ = stream.read(&mut byte).await;
                                }
                                break;
                            }
                        }
                    }
                    let _ = stream.shutdown().await;
                })
            })
        };
        let shown = Arc::new(Mutex::new(identity.clone()));
        let address = tls_listener(shown.clone(), on_connection).await;
        Self {
            address,
            shown,
            kept,
        }
    }

    /// Where it is reached.
    pub fn url(&self) -> String {
        url_of(self.address)
    }

    /// From now on proving itself with `identity`, on every connection that
    /// comes: the same address, another instance or the same one with another
    /// certificate. Connections made already go on with what they started with.
    pub fn show(&self, identity: TlsIdentity) {
        *self
            .shown
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = identity;
    }

    /// The fingerprint of the certificate it shows now.
    pub fn fingerprint(&self) -> String {
        self.identity().fingerprint().to_string()
    }

    /// The identity it proves itself with now.
    pub fn identity(&self) -> TlsIdentity {
        self.shown
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// How many connections have completed a handshake with it.
    pub fn handshakes(&self) -> usize {
        self.kept.handshakes.load(Ordering::SeqCst)
    }

    /// Wait until `count` connections have been heard to the end, each with
    /// its request or with nothing on it, and fail the test if that never
    /// comes to pass. For a test that then counts the handshakes or the
    /// requests: the count is taken once nothing more is on its way, and
    /// every handshake it has let in is counted by then.
    pub async fn settled_at(&self, count: usize) {
        let until = tokio::time::Instant::now() + SOON;
        while self.asked().len() < count {
            assert!(
                tokio::time::Instant::now() < until,
                "{} of {count} connections completed a handshake and {} were heard",
                self.handshakes(),
                self.asked().len()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Every request it has been given, head and body, after decryption, as
    /// it came. A connection on which nothing was said is one request with
    /// nothing in it.
    pub fn asked(&self) -> Vec<String> {
        self.kept.asked()
    }

    /// How many bytes of HTTP it has been given, after decryption. Counted
    /// from the end of the handshake on: anything of a request is in it.
    pub fn received(&self) -> usize {
        self.kept.received.load(Ordering::SeqCst)
    }

    /// How many bytes it has said past the head of an answer that never ends.
    pub fn said(&self) -> usize {
        self.kept.said.load(Ordering::SeqCst)
    }

    /// Wait for the answer that never ends to be over, because the other side
    /// let go of the connection. The test fails if it never is.
    pub async fn settled(&self) {
        let until = tokio::time::Instant::now() + SOON;
        while !self.kept.settled.load(Ordering::SeqCst) {
            assert!(
                tokio::time::Instant::now() < until,
                "the other side went on being listened to for {SOON:?}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

/// One request as it comes: its head, and its body if the head says how long
/// that is. To the end of the connection if it ends first.
async fn hear(stream: &mut (impl AsyncRead + Unpin)) -> Vec<u8> {
    let mut request = Vec::new();
    let mut byte = [0u8; 1];
    while !request.ends_with(b"\r\n\r\n") && request.len() < 64 * 1024 {
        match stream.read(&mut byte).await {
            Ok(0) | Err(_) => return request,
            Ok(_) => request.push(byte[0]),
        }
    }
    let length = String::from_utf8_lossy(&request)
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    // The body is read to its end, up to a point: one that goes on for ever is not waited for.
    let mut body = vec![0u8; length.min(16 * 1024 * 1024)];
    let _ = stream.read_exact(&mut body).await;
    request.extend_from_slice(&body);
    request
}

/// Write, and flush. Whether it all went out.
///
/// Flushed, always: the runtime's `write_all` ends once every byte was taken,
/// and a TLS layer takes bytes it has not yet put on the socket. Left
/// unflushed, the end of what was written may never leave.
async fn say(stream: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> bool {
    stream.write_all(bytes).await.is_ok() && stream.flush().await.is_ok()
}

/// A port that takes connections and never says a word on them: an address
/// where the connection is made and nothing answers the handshake.
pub struct Silent {
    pub address: SocketAddr,
    /// How many connections have been made to it.
    connections: Arc<AtomicUsize>,
    task: JoinHandle<()>,
}

impl Silent {
    /// Where it is.
    pub fn url(&self) -> String {
        url_of(self.address)
    }

    /// How many connections have been made to it.
    pub fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }

    /// Let go of every connection it was holding.
    pub async fn stop(self) {
        self.task.abort();
    }
}

/// [`Silent`], on `127.0.0.1` on any free port.
pub async fn silent_port() -> Silent {
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .await
        .expect("listen for the test");
    let address = listener.local_addr().expect("where it listens");
    let connections = Arc::new(AtomicUsize::new(0));
    let counted = connections.clone();
    let task = tokio::spawn(async move {
        let mut held = Vec::new();
        loop {
            if let Ok((stream, _)) = listener.accept().await {
                counted.fetch_add(1, Ordering::SeqCst);
                held.push(stream);
            }
        }
    });
    Silent {
        address,
        connections,
        task,
    }
}

/// The address of a port that was listening a moment ago and is not now:
/// nothing answers there.
pub fn refused_address() -> SocketAddr {
    let listener = std::net::TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .expect("listen for a moment");
    listener.local_addr().expect("where it listened")
}

/// A port that counts the connections made to it and closes each at once: a
/// test looks at the count to know that something was never connected to.
pub struct Tripwire {
    pub address: SocketAddr,
    pub connections: Arc<AtomicUsize>,
    task: JoinHandle<()>,
}

impl Tripwire {
    /// Where it is.
    pub fn url(&self) -> String {
        url_of(self.address)
    }

    /// How many connections have been made to it.
    pub fn count(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }
}

impl Drop for Tripwire {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// [`Tripwire`], on `127.0.0.1` on any free port.
pub async fn tripwire() -> Tripwire {
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .await
        .expect("listen for the test");
    let address = listener.local_addr().expect("where it listens");
    let connections = Arc::new(AtomicUsize::new(0));
    let counted = connections.clone();
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            counted.fetch_add(1, Ordering::SeqCst);
            drop(stream);
        }
    });
    Tripwire {
        address,
        connections,
        task,
    }
}

/// How much memory a thread is holding, counted by the allocator itself: what
/// the thread asked for and has not given back. Every allocation on the
/// thread is in it and nothing from any other thread, so in a test it is that
/// test's figure alone, whatever else runs beside it. The threads a test's
/// work runs on are the test's own: its runtime is a single-threaded one.
mod held {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;

    pub(super) struct Counting;

    thread_local! {
        static NOW: Cell<usize> = const { Cell::new(0) };
        static MOST: Cell<usize> = const { Cell::new(0) };
    }

    fn account(change: isize) {
        // Not counted on a thread that is on its way out, or before its figures exist: nothing is read there.
        let _ = NOW.try_with(|now| {
            let held = now.get().saturating_add_signed(change);
            now.set(held);
            let _ = MOST.try_with(|most| most.set(most.get().max(held)));
        });
    }

    // SAFETY: every allocation is passed on to the system allocator unchanged, and only its size is noted.
    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let at = System.alloc(layout);
            if !at.is_null() {
                account(layout.size() as isize);
            }
            at
        }

        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            let at = System.alloc_zeroed(layout);
            if !at.is_null() {
                account(layout.size() as isize);
            }
            at
        }

        unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
            System.dealloc(at, layout);
            account(-(layout.size() as isize));
        }

        unsafe fn realloc(&self, at: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            let at = System.realloc(at, layout, new_size);
            if !at.is_null() {
                account(new_size as isize - layout.size() as isize);
            }
            at
        }
    }

    /// The most held since [`put_back`].
    pub fn most() -> usize {
        MOST.try_with(|most| most.get()).unwrap_or(0)
    }

    /// Held at this moment.
    pub fn now() -> usize {
        NOW.try_with(|now| now.get()).unwrap_or(0)
    }

    /// Count the most held from now on, and not from whatever went before.
    pub fn put_back() {
        let now = now();
        let _ = MOST.try_with(|most| most.set(now));
    }
}

#[global_allocator]
static ALLOCATOR: held::Counting = held::Counting;

/// The most memory the thread has held since [`put_back`], in bytes: what it
/// asked the allocator for and had not given back. This thread's alone, so in
/// a test it is that test's figure whatever else runs beside it: a test's
/// runtime is a single-threaded one, and everything it starts runs on the
/// thread it is called from.
pub fn held_most() -> usize {
    held::most()
}

/// Held at this moment, as [`held_most`] counts it.
pub fn held_now() -> usize {
    held::now()
}

/// Count the most memory held from now on. What the thread held before is
/// not held against it.
pub fn held_from_now() {
    held::put_back();
}
