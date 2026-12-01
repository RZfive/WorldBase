//! Asking an address who is there, without saying anything: how
//! [`PeerChannel::retrust`](super::api::PeerChannel::retrust) takes a
//! certificate from an instance instead of from its announcement.
//!
//! A probe is a TLS handshake with this instance's identity and nothing more.
//! Nothing is written on a connection before its handshake is complete, and
//! that is the TLS library's doing and not a matter of timing; once it is
//! complete, or has failed, the connection is dropped without a request on
//! it. So an address learns that this instance asked, and nothing of why or
//! what about.
//!
//! What the other side showed is read off the handshake, and that is all a
//! probe is judged by. Nothing is written to the record of peer certificates
//! here: a certificate has only shown itself, and whether it is recorded is
//! for [`retrust`](super::api::PeerChannel::retrust) to decide, once it is
//! known to be the instance looked for.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::WebPkiSupportedAlgorithms;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use tokio::net::TcpStream;

use super::address::{Host, LanUrl};
use super::client::CONNECT_TIMEOUT;
use super::identity::{self, LanCertificate, TlsIdentity};
use super::util;

/// How long a probe may take, from the connection being made to the handshake
/// being done: what a request's connection is given. An address that has not
/// answered by then is one nobody is at, as far as this can tell.
pub(super) const PROBE_TIMEOUT: Duration = CONNECT_TIMEOUT;

/// What came of asking an address, as far as can be told without sending
/// anything but a handshake.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Answer {
    /// The instance looked for completed the handshake, with a certificate
    /// that reads, holds now and names it. Completing the handshake is what
    /// proves that whoever showed the certificate holds the key behind it.
    It(LanCertificate),
    /// Somebody showing a certificate that says it is the instance looked
    /// for, and is no good: out of time, or written in a way that cannot be
    /// checked. It says it is the instance, so no other address is to be
    /// believed over it: what is elsewhere may well be somebody else.
    Unusable,
    /// Another instance, or nothing that completed a handshake, or nothing
    /// answering at all.
    Another,
}

/// Ask who is at `target`, looking for `peer_id`, as this instance.
///
/// `Err` only when this instance's own identity cannot be made into a TLS
/// configuration, which is the fault of no address.
pub(super) async fn probe(
    identity: &TlsIdentity,
    peer_id: &str,
    target: &LanUrl,
) -> anyhow::Result<Answer> {
    let shown = Arc::new(Mutex::new(None));
    let connector = tokio_rustls::TlsConnector::from(Arc::new(config(identity, shown.clone())?));
    let hello = async {
        let stream = dial(target).await?;
        stream.set_nodelay(true)?;
        connector.connect(hello_name(target), stream).await
    };
    // The connection is gone by the time this is said, whichever way it went:
    // nothing is written on it but the handshake.
    let complete = matches!(tokio::time::timeout(PROBE_TIMEOUT, hello).await, Ok(Ok(_)));
    let shown = util::lock(&shown).take();
    Ok(match shown {
        Some(der) => judged(&der, complete, peer_id, Utc::now()),
        // Nothing showed a certificate: refused, silent, or not TLS.
        None => Answer::Another,
    })
}

/// The TLS configuration of a probe: this instance's certificate and key, and
/// a check of the other side's certificate that only keeps what was shown.
fn config(
    identity: &TlsIdentity,
    shown: Arc<Mutex<Option<Vec<u8>>>>,
) -> anyhow::Result<rustls::ClientConfig> {
    let verifier = Arc::new(AnyServer {
        shown,
        algorithms: super::provider().signature_verification_algorithms,
    });
    let (certificate, private_key) = identity.tls_pair();
    let mut tls = rustls::ClientConfig::builder_with_provider(super::provider())
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_client_auth_cert(certificate, private_key)?;
    // As the client that sends requests speaks, so that an instance answers the same way to both.
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    // No resumption, for the reason the client has none: every connection proves a certificate of its own.
    tls.resumption = rustls::client::Resumption::disabled();
    Ok(tls)
}

/// A connection to `target`, before anything is said on it.
async fn dial(target: &LanUrl) -> std::io::Result<TcpStream> {
    match target.host() {
        Host::Address(address) => TcpStream::connect(SocketAddr::new(address, target.port())).await,
        // The one name there is, left to the system to find: it can only ever be this machine.
        Host::Localhost => TcpStream::connect(("localhost", target.port())).await,
    }
}

/// The name to say hello to. It goes into the hello and nowhere else: whoever
/// answers is judged by its certificate, never by the name it was called by.
fn hello_name(target: &LanUrl) -> ServerName<'static> {
    match target.host() {
        Host::Address(address) => ServerName::IpAddress(address.into()),
        // `localhost` is a name as they come. Were it not taken for one, the loopback is where it can only ever be.
        Host::Localhost => ServerName::try_from("localhost")
            .unwrap_or_else(|_| ServerName::from(IpAddr::V4(Ipv4Addr::LOCALHOST))),
    }
}

/// What the certificate `der` says of whether `peer_id` is the one that
/// showed it, in a handshake that did or did not end well, as of `now`.
fn judged(der: &[u8], complete: bool, peer_id: &str, now: DateTime<Utc>) -> Answer {
    if let Ok(certificate) = identity::examine(der, now) {
        // A certificate that holds is the instance's only if the handshake it was shown in was completed: that is what proves the key behind it is held by whoever showed it. A certificate copied from elsewhere proves nothing, whoever it names.
        return if complete && certificate.instance_id() == peer_id {
            Answer::It(certificate)
        } else {
            Answer::Another
        };
    }
    // No good to go by, and saying it is the instance all the same. Judged whatever became of the handshake: a certificate that does not hold is none the worse for having been shown by somebody who did not complete it.
    match identity::names(der) {
        Some(name) if name == peer_id => Answer::Unusable,
        _ => Answer::Another,
    }
}

/// Takes whatever certificate the other side shows, and keeps it.
///
/// Kept and not judged, so that the handshake goes on to what it alone can
/// settle: that whoever is there holds the key of the certificate it showed.
/// What the certificate is worth is [`judged`] afterwards, all at once.
#[derive(Debug)]
struct AnyServer {
    shown: Arc<Mutex<Option<Vec<u8>>>>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for AnyServer {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        // A chain is not an instance's certificate, whoever else is in it, and nothing is made of it: as the client that sends requests makes nothing of one.
        if !intermediates.is_empty() {
            return Err(rustls::Error::General(
                "a chain of certificates is not an instance's certificate".to_string(),
            ));
        }
        *util::lock(&self.shown) = Some(end_entity.as_ref().to_vec());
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

#[cfg(test)]
mod tests {
    use super::super::address::assert_lan_url;
    use super::super::testing::{self, Scripted};
    use super::*;
    use chrono::TimeDelta;

    /// An identity made now, for an instance called `id`.
    fn who(id: &str) -> TlsIdentity {
        TlsIdentity::make(id, Utc::now()).expect("an identity")
    }

    /// An address on the loopback, as the channel takes one.
    fn at(url: &str) -> LanUrl {
        assert_lan_url(url).expect("the loopback is somewhere an instance may be")
    }

    #[test]
    fn a_certificate_is_the_instance_s_only_when_the_handshake_it_was_shown_in_was_completed() {
        let now = Utc::now();
        let bob = who("bob");
        let mallory = who("mallory");
        let says = |der: &[u8], complete: bool, at: DateTime<Utc>| judged(der, complete, "bob", at);

        // Bob's certificate, by the key behind it: bob. Shown by whoever does not hold that key: nobody.
        assert_eq!(
            says(bob.certificate_der(), true, now),
            Answer::It(bob.certificate().clone())
        );
        assert_eq!(says(bob.certificate_der(), false, now), Answer::Another);
        // A certificate that holds, and names another instance.
        assert_eq!(says(mallory.certificate_der(), true, now), Answer::Another);
        assert_eq!(says(mallory.certificate_der(), false, now), Answer::Another);

        // Out of time, and naming bob: no good, and bob's all the same, however the handshake went.
        let old = TlsIdentity::make("bob", now - TimeDelta::days(4000)).expect("an identity");
        let early = TlsIdentity::make("bob", now + TimeDelta::days(3)).expect("an identity");
        for der in [old.certificate_der(), early.certificate_der()] {
            assert_eq!(says(der, true, now), Answer::Unusable);
            assert_eq!(says(der, false, now), Answer::Unusable);
        }
        // Out of time, and naming another instance: nothing to do with bob.
        let old_mallory =
            TlsIdentity::make("mallory", now - TimeDelta::days(4000)).expect("an identity");
        assert_eq!(
            says(old_mallory.certificate_der(), true, now),
            Answer::Another
        );
        // And when it does hold, it is whoever it names.
        assert_eq!(
            says(old.certificate_der(), true, now - TimeDelta::days(4000)),
            Answer::It(old.certificate().clone())
        );

        // Not a certificate at all.
        for nothing in [
            Vec::new(),
            vec![0x30, 0x03, 0x02, 0x01],
            vec![0xff; 700],
            b"hello".to_vec(),
        ] {
            assert_eq!(
                says(&nothing, true, now),
                Answer::Another,
                "{} bytes",
                nothing.len()
            );
            assert_eq!(says(&nothing, false, now), Answer::Another);
        }
    }

    #[tokio::test]
    async fn a_probe_sends_nothing_but_the_handshake_whatever_answers() {
        let me = who("alice");
        let bob = who("bob");

        // The instance looked for.
        let bobs =
            Scripted::answering(&bob, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}").await;
        assert_eq!(
            probe(&me, "bob", &at(&bobs.url())).await.expect("a probe"),
            Answer::It(bob.certificate().clone())
        );
        // Another instance, well made and holding.
        let other = Scripted::answering(
            &who("mallory"),
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}",
        )
        .await;
        assert_eq!(
            probe(&me, "bob", &at(&other.url())).await.expect("a probe"),
            Answer::Another
        );
        // Out of time, and naming the instance looked for.
        let old =
            TlsIdentity::make("bob", Utc::now() - TimeDelta::days(4000)).expect("an identity");
        let expired =
            Scripted::answering(&old, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}").await;
        assert_eq!(
            probe(&me, "bob", &at(&expired.url()))
                .await
                .expect("a probe"),
            Answer::Unusable
        );

        // Each was asked by a handshake and by nothing else: not one byte of HTTP reached any of them, and nothing was recorded anywhere.
        for asked in [&bobs, &other, &expired] {
            asked.settled_at(1).await;
            assert_eq!(asked.handshakes(), 1);
            assert_eq!(asked.received(), 0, "a probe was sent as HTTP");
            assert_eq!(
                asked.asked(),
                [String::new()],
                "a connection with nothing said on it is what each was given"
            );
        }

        // A port that says nothing, and one that is not there.
        let silent = testing::silent_port().await;
        assert_eq!(
            probe(&me, "bob", &at(&silent.url()))
                .await
                .expect("a probe"),
            Answer::Another
        );
        silent.stop().await;
        let refused = testing::url_of(testing::refused_address());
        assert_eq!(
            probe(&me, "bob", &at(&refused)).await.expect("a probe"),
            Answer::Another
        );

        // By name too: the same instance, and another one, and the name it was called by is no part of it.
        assert_eq!(
            probe(&me, "mallory", &at(&other.url()))
                .await
                .expect("a probe"),
            Answer::It(other.identity().certificate().clone())
        );
        assert_eq!(
            probe(&me, "nobody", &at(&bobs.url()))
                .await
                .expect("a probe"),
            Answer::Another
        );
    }

    #[tokio::test]
    async fn a_port_that_never_answers_is_not_waited_for_long() {
        let me = who("alice");
        let silent = testing::silent_port().await;
        let began = std::time::Instant::now();
        assert_eq!(
            probe(&me, "bob", &at(&silent.url()))
                .await
                .expect("a probe"),
            Answer::Another
        );
        let took = began.elapsed();
        assert!(
            PROBE_TIMEOUT.mul_f32(0.8) <= took && took < PROBE_TIMEOUT.mul_f32(1.7),
            "waited for {took:?}, not about {PROBE_TIMEOUT:?}"
        );
        silent.stop().await;
    }
}
