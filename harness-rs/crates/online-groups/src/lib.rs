//! Groups shared between WorldBase instances on a LAN.
//!
//! Everything a group does lives here: who is in it, what was said, the
//! invitations and requests waiting in the inbox, the files sent along, and
//! the tasks handed between Agents. Each instance keeps its own copy of every
//! group it is in and brings the others up to date, so there is no server.
//!
//! The crate owns no socket. It speaks to the other instances only through a
//! [`PeerChannel`] the host hands it, and to its own host only through a
//! [`HostBridge`]: the host is what runs an Agent, and what tells the window
//! that something changed.
//!
//! The files are those the TypeScript implementation wrote, and are read as
//! it read them, so a profile from before the move into Rust opens unchanged.
//! Written again, a file is laid out as the TypeScript store laid it out, with
//! three fields more in the inbox, each written only where it has a value:
//! `toPeerId` and `answerableBy` on a request to join that this instance sent,
//! and `fromSafetyCode` on an invitation, or on a request that arrived
//! straight from the instance asking. The TypeScript store writes only the
//! fields it knows, so an inbox it saves loses the three. The words every
//! refusal had in the TypeScript are kept, because the window shows them as
//! they are.
//!
//! To use it: [`OnlineGroups::open`], then [`OnlineGroups::attach_channel`]
//! once the channel exists, [`OnlineGroups::start`] on a Tokio runtime
//! thread, and [`OnlineGroups::dispatch`] for every call from the host. The
//! kinds of request this crate makes of the host are named by
//! [`worldbase_lan::bridge::request`].

pub mod connect;
mod error;
mod mentions;
mod messages;
mod normalize;
mod routes;
mod service;
mod store;
#[cfg(test)]
mod testing;
mod text;
mod types;

#[cfg(test)]
mod acceptance;

pub use error::{code, GroupError, GroupResult};
pub use mentions::{address_room, RoomAddress};
pub use service::{OnlineGroups, OpenOptions};
pub use types::REACTION_EMOJI;
pub use worldbase_lan::bridge::{HostBridge, NoHost};
pub use worldbase_lan::channel::{PeerChannel, PeerRequest, PeerResponse};
pub use worldbase_lan::DiscoveryIdentity;
