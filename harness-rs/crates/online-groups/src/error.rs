//! The one kind of error this crate hands out, to the host and to the channel
//! alike.
//!
//! Before the move into Rust a refusal was an `Error` thrown across IPC and
//! only its message reached the window. The message is still what the person
//! reads, word for word; the code is new and only for the host to tell one
//! refusal from another without reading Chinese.

use serde::{Deserialize, Serialize};

/// Codes a host can branch on. The list is not closed: a code that is not
/// recognised is reported, not treated as fatal.
pub mod code {
    /// An argument that is not what the call takes. The words are the
    /// implementation's, since before the move this was a `TypeError` from the
    /// JavaScript engine.
    pub const INVALID_ARGUMENT: &str = "invalid-argument";
    /// No such group, attachment, invitation or delegation.
    pub const NOT_FOUND: &str = "not-found";
    /// Asked of somebody who may not: not the owner, not an admin, not a
    /// member.
    pub const FORBIDDEN: &str = "forbidden";
    /// Something this instance depends on did not answer: another instance, the
    /// host, or the Agent runner.
    pub const UNAVAILABLE: &str = "unavailable";
    /// A file could not be read or written.
    pub const IO: &str = "io";
    /// Another instance asked for something it may not have. The words are
    /// what that instance is answered with.
    pub const REFUSED: &str = "refused";
    /// Too much of the same thing in too short a time.
    pub const RATE_LIMITED: &str = "rate-limited";
    /// Nothing else fits.
    pub const INTERNAL: &str = "internal";
    /// The host asked for a method this crate does not have.
    pub const UNKNOWN_METHOD: &str = "unknown-method";
}

/// A refusal, in the words the window shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupError {
    /// One of the codes in [`code`], for the host.
    pub code: String,
    /// What the person is told. These are the messages the TypeScript
    /// implementation threw, unchanged, because the window shows them as they
    /// are.
    pub message: String,
}

impl GroupError {
    /// A refusal with a code of the caller's choosing.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    /// An argument that is not what the call takes.
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(code::INVALID_ARGUMENT, message)
    }

    /// Nothing by that name.
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(code::NOT_FOUND, message)
    }

    /// Asked of somebody who may not.
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(code::FORBIDDEN, message)
    }

    /// Something this instance depends on did not answer.
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(code::UNAVAILABLE, message)
    }

    /// A file could not be read or written. The operating system's own words
    /// are all there is to go on.
    pub fn io(error: std::io::Error) -> Self {
        Self::new(code::IO, error.to_string())
    }

    /// Nothing else fits.
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(code::INTERNAL, message)
    }
}

impl std::fmt::Display for GroupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for GroupError {}

/// What every call in this crate returns.
pub type GroupResult<T> = Result<T, GroupError>;
