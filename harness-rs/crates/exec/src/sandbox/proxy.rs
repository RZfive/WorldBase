//! An outbound capability bound to this job. No forwarding of plain HTTP,
//! arbitrary ports, private addresses, or destinations learned from tools.
use super::*;
use std::net::{IpAddr, SocketAddr};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{timeout, Duration},
};

/// The Electron host creates a per-launch model relay. An environment
/// variable naming a port alone is never sufficient to open it. The listener
/// proves it has the matching one-use ticket before the worker even exists.
/// Its separate request credential is never used for this probe.
pub(super) fn verify_relay(ticket: &OsStr) -> Result<u16> {
    use std::io::{Read, Write};
    let (port, proof) = ticket
        .to_str()
        .and_then(|s| s.split_once(':'))
        .context("invalid model relay ticket")?;
    let port = port.parse::<u16>()?;
    ensure!(
        port >= 1024 && proof.len() == 64 && proof.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid model relay ticket"
    );
    let deadline = Duration::from_secs(3);
    let mut socket =
        std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), deadline)?;
    socket.set_write_timeout(Some(deadline))?;
    socket.set_read_timeout(Some(deadline))?;
    // Only reveal the launcher's half of the random ticket. An anonymous
    // loopback client cannot trigger delivery of the task on stdin.
    write!(socket, "HEAD /_worldbase/verify HTTP/1.0\r\nHost: 127.0.0.1\r\nX-WorldBase-Challenge: {}\r\nConnection: close\r\n\r\n", &proof[..32])?;
    let mut response = String::new();
    socket.take(1024).read_to_string(&mut response)?;
    ensure!(
        response.starts_with("HTTP/1.1 204 ")
            && response
                .lines()
                .take_while(|line| !line.is_empty())
                .any(|line| line.strip_prefix("X-WorldBase-Proof: ") == Some(proof)),
        "unverified model relay"
    );
    Ok(port)
}

#[derive(Debug)]
pub(super) struct Proxy {
    pub port: u16,
    supervisor: tokio::task::JoinHandle<()>,
}
impl Drop for Proxy {
    fn drop(&mut self) {
        self.supervisor.abort();
    }
}
impl Proxy {
    pub fn start(profile: Profile) -> Result<Option<Self>> {
        if !matches!(
            profile,
            Profile::Install | Profile::Dependencies(_) | Profile::Agent { .. }
        ) {
            return Ok(None);
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let listener = TcpListener::from_std(listener)?;
        let supervisor = tokio::spawn(async move {
            let mut tasks = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    result=listener.accept(), if tasks.len()<32=>{
                        let Ok((stream,_))=result else {break;};
                        tasks.spawn(async move{
                            let _=serve(stream,profile).await;
                        });
                    }
                    _=tasks.join_next(),if !tasks.is_empty()=>{}
                }
            }
        });
        Ok(Some(Self { port, supervisor }))
    }
}
fn allowed(profile: Profile, host: &str) -> bool {
    match profile {
        Profile::Install => Registry::Npm.hosts().contains(&host),
        Profile::Dependencies(registry) => registry.hosts().contains(&host),
        Profile::Agent { .. } => matches!(
            host,
            "api.openai.com"
                | "chatgpt.com"
                | "auth.openai.com"
                | "api.anthropic.com"
                | "claude.ai"
                | "console.anthropic.com"
                | "opencode.ai"
        ),
        _ => false,
    }
}
fn public(addr: &SocketAddr) -> bool {
    if crate::synthetic_dns::is_benchmark_address(addr.ip()) {
        return false;
    }
    match addr.ip() {
        IpAddr::V4(ip) => {
            !ip.is_private()
                && !ip.is_link_local()
                && !ip.is_loopback()
                && !ip.is_multicast()
                && !ip.is_documentation()
                && !matches!(
                    ip.octets(),
                    [0 | 224..=255, ..] | [100, 64..=127, ..] | [192, 0, 0, _]
                )
        }
        IpAddr::V6(ip) => {
            (ip.segments()[0] & 0xe000) == 0x2000
                && !matches!(ip.segments(), [0x2001, 0 | 0xdb8, ..] | [0x2002, ..])
        }
    }
}
async fn tunnel(stream: &mut TcpStream, profile: Profile) -> Result<(TcpStream, String)> {
    let mut bytes = [0; 8192];
    let mut used = 0;
    loop {
        let n = stream.read(&mut bytes[used..]).await?;
        ensure!(n > 0, "invalid proxy handshake");
        used += n;
        if bytes[..used].ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let first = std::str::from_utf8(&bytes[..used])?
        .lines()
        .next()
        .context("missing request")?;
    let host = first
        .strip_prefix("CONNECT ")
        .and_then(|v| {
            v.strip_suffix(":443 HTTP/1.1")
                .or_else(|| v.strip_suffix(":443 HTTP/1.0"))
        })
        .context("CONNECT to HTTPS only")?;
    ensure!(allowed(profile, host), "unapproved destination");
    let addrs: Vec<_> = tokio::net::lookup_host((host, 443)).await?.collect();
    ensure!(!addrs.is_empty(), "no public destination");
    if !addrs.iter().all(public) {
        ensure!(
            matches!(profile, Profile::Install | Profile::Dependencies(_)),
            "blocked destination"
        );
        crate::synthetic_dns::validate(&addrs).await?;
    }
    Ok((TcpStream::connect(&addrs[..]).await?, host.to_owned()))
}

// A TUN may route by SNI. Check the actual TLS name before forwarding a
// single byte. Neither terminate TLS nor accept a certificate for the tool.
async fn registry_hello(
    stream: &mut (impl tokio::io::AsyncRead + Unpin),
    peer: &mut (impl tokio::io::AsyncWrite + Unpin),
    host: &str,
) -> Result<()> {
    let mut parser = rustls::server::Acceptor::default();
    let mut hello = Vec::new();
    let mut buf = [0; 4096];
    while hello.len() < 65536 {
        let size = stream.read(&mut buf).await?;
        ensure!(size > 0, "empty TLS handshake");
        hello.extend_from_slice(&buf[..size]);
        let mut input = &buf[..size];
        while !input.is_empty() {
            ensure!(parser.read_tls(&mut input)? != 0, "invalid TLS handshake");
            if let Some(parsed) = parser
                .accept()
                .map_err(|_| anyhow::anyhow!("invalid TLS handshake"))?
            {
                ensure!(
                    parsed.client_hello().server_name() == Some(host),
                    "registry TLS name mismatch"
                );
                peer.write_all(&hello).await?;
                return Ok(());
            }
        }
    }
    bail!("oversized TLS handshake")
}
async fn serve(mut stream: TcpStream, profile: Profile) -> Result<()> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(600);
    let Ok(Ok((mut peer, host))) =
        timeout(Duration::from_secs(15), tunnel(&mut stream, profile)).await
    else {
        stream.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n").await?;
        return Ok(());
    };
    stream
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await?;
    if matches!(profile, Profile::Install | Profile::Dependencies(_)) {
        timeout(
            Duration::from_secs(15),
            registry_hello(&mut stream, &mut peer, &host),
        )
        .await??;
    }
    // A buffered model reply can take longer than an installation. Once
    // connected, an agent tunnel belongs to the sandbox lease until EOF.
    let relay = tokio::io::copy_bidirectional(&mut stream, &mut peer);
    if matches!(profile, Profile::Agent { .. }) {
        relay.await?;
    } else {
        tokio::time::timeout_at(deadline, relay).await??;
    }
    Ok(())
}

#[test]
fn policy_is_endpoint_specific() {
    assert!(allowed(Profile::Install, "registry.npmjs.org"));
    assert!(!allowed(Profile::Install, "registry.npmjs.org.example"));
    assert!(!allowed(Profile::Workspace, "registry.npmjs.org"));
    for family in Registry::ALL {
        assert_eq!(Registry::parse(family.id()), Some(family));
        assert!(Profile::parse(family.id()).is_err());
        for host in family.hosts() {
            let profile = Profile::Dependencies(family);
            assert!(allowed(profile, host));
            assert!(!allowed(profile, &format!("{host}.example")));
            assert!(!allowed(Profile::ReadOnly, host));
            assert!(!allowed(Profile::Workspace, host));
        }
    }
    assert!(!allowed(
        Profile::Dependencies(Registry::Cargo),
        "registry.npmjs.org"
    ));
    for addr in [
        "127.0.0.1:443",
        "169.254.169.254:443",
        "10.0.0.1:443",
        "[::1]:443",
        "[::ffff:127.0.0.1]:443",
        "[fc00::1]:443",
    ] {
        assert!(!public(&addr.parse().unwrap()));
    }
}

#[tokio::test]
async fn registry_must_match_the_actual_tls_name_before_forwarding() -> Result<()> {
    let config = rustls::ClientConfig::builder_with_provider(
        rustls::crypto::ring::default_provider().into(),
    )
    .with_safe_default_protocol_versions()?
    .with_root_certificates(rustls::RootCertStore::empty())
    .with_no_client_auth();
    let mut client = rustls::ClientConnection::new(config.into(), "index.crates.io".try_into()?)?;
    let mut hello = Vec::new();
    client.write_tls(&mut hello)?;
    let mut forwarded = Vec::new();
    for bytes in [hello.as_slice(), &hello[..3], b"GET / HTTP/1.1\r\n"] {
        assert!(registry_hello(&mut &bytes[..], &mut forwarded, "pypi.org")
            .await
            .is_err());
        assert!(forwarded.is_empty());
    }
    registry_hello(&mut hello.as_slice(), &mut forwarded, "index.crates.io").await?;
    assert_eq!(forwarded, hello);
    Ok(())
}
