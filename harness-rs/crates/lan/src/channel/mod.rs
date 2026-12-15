//! The channel between instances: HTTPS with a certificate at both ends.
//!
//! Discovery says who is on the LAN. The channel is how they talk once they
//! know: every request any instance makes of another goes through here, and
//! nothing else on this machine talks to another instance.
//!
//! [`api`] is the seam the online-group service is written against and is
//! settled; the rest of this module is the LAN implementation of it.
//! [`service`] is the one to start from: it holds the two ends and answers
//! the host's `lan.channel.*` requests.

pub mod address;
pub mod api;
mod client;
mod invite;
pub mod identity;
pub mod interfaces;
pub mod pins;
mod probe;
pub mod relay;
pub mod server;
pub mod service;
pub mod task_link;
mod storage;
mod util;

#[cfg(test)]
pub(crate) mod testing;

use std::sync::{Arc, OnceLock};

pub use api::{
    AnnouncedPeer, BoxFuture, DiscoverySnapshot, LanError, LanIdentity, PeerChannel, PeerHandler,
    PeerLink, PeerRequest, PeerResponse,
};
pub use identity::{LanCertificate, TlsIdentity};
pub use pins::Pins;
pub use service::{Channel, ChannelStatus, StartOptions};

/// The cryptography everything in the channel is done with. Chosen here, once
/// for all of it: which provider rustls falls back to otherwise depends on
/// what else the process has installed, and the certificates written here are
/// read by every instance.
pub(crate) fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    static PROVIDER: OnceLock<Arc<rustls::crypto::CryptoProvider>> = OnceLock::new();
    Arc::clone(PROVIDER.get_or_init(|| Arc::new(rustls::crypto::ring::default_provider())))
}
