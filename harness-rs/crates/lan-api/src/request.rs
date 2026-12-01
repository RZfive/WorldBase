//! What the LAN interface may ask of the host: the requests that go through
//! `HostBridge::request`.
//!
//! Unless said otherwise the host answers `Ok(value)`. When the operation itself fails
//! it answers `Ok({"error": "<text>"})`, which reaches the client as a `500 {"error"}`,
//! the way an exception thrown inside the route used to. `Err` is for when there is no
//! host or it takes too long, and reaches the client as a 502.

use std::time::Duration;

use worldbase_lan::bridge::AGENT_REQUEST_TIMEOUT;

use crate::timeout;

/// `lanApi.ai.chat`: run a chat round.
///
/// In: `{ messages }`, the `messages` of the request body as they were. Out: whatever
/// `engine.chat(messages)` returns, which becomes the response body as it is; `null`
/// is a valid answer.
pub const AI_CHAT: &str = "lanApi.ai.chat";

/// `lanApi.ai.tools`: list the tools the AI may use.
///
/// In: `{}`. Out: an array of tool descriptions, what `getAvailableTools()` returned.
pub const AI_TOOLS: &str = "lanApi.ai.tools";

/// `lanApi.ai.configure`: configure the AI engine with what the request body held.
///
/// In: `{ apiKey?, baseUrl?, model? }`, each present only when the body had it, with
/// any value it had. Out: any object; its contents are not used.
pub const AI_CONFIGURE: &str = "lanApi.ai.configure";

/// `lanApi.ai.settings.get`: read the AI settings.
///
/// In: `{}`. Out: `{ apiKey, baseUrl, model }`, which becomes the response body as it
/// is.
pub const AI_SETTINGS_GET: &str = "lanApi.ai.settings.get";

/// `lanApi.ai.settings.save`: save the AI settings, then configure the engine with them.
///
/// In: `{ apiKey?, baseUrl?, model? }`, only the keys whose value in the body was a
/// string. Out: any object; its contents are not used. When saving fails the host
/// answers `{ error }` and need not configure.
pub const AI_SETTINGS_SAVE: &str = "lanApi.ai.settings.save";

/// `lanApi.system.status`: the host's system status.
///
/// In: `{}`. Out: the status snapshot, which becomes the response body as it is.
pub const SYSTEM_STATUS: &str = "lanApi.system.status";

/// `lanApi.im.handle`: one request to `/api/im`, once the HTTP side of it is done.
///
/// In:
///
/// ```json
/// {
///   "route": "health" | "webhook" | "openclaw",
///   "method": "GET" | "POST" | "HEAD",
///   "connectorType": "<decoded, webhook and openclaw only; openclaw's is \"custom\">",
///   "bindingId": "<decoded, when the path had one>",
///   "query": { "<name>": "<value>" | ["<value>", "..."] | { "<nested>": "..." } },
///   "search": "?<the query string as it came, or nothing>",
///   "headers": { "<lower-case name>": "<value, repeats joined with \", \">" },
///   "body": "<what a body parser made of the body; {} when none did>",
///   "rawBody": "<the body's bytes, base64; absent when empty>"
/// }
/// ```
///
/// `query` is the query string as Express parsed it by default, which is what `req.query`
/// was: a name that appeared once is a string, one that repeated an array, and a name with
/// brackets in it a nested object or array. `search` is the same query string left unparsed,
/// for a check that needs its bytes as they came. `rawBody` is what a signature has to be
/// checked against, as it was `req.rawBody`.
///
/// Out: `{ status, body, contentType? }`. A `body` that is not a string is sent as
/// JSON. A string is sent as it is: with `contentType` when given, otherwise as
/// `text/html; charset=utf-8`.
pub const IM_HANDLE: &str = "lanApi.im.handle";

/// How long the interface waits for the host to answer a kind of request. A chat and
/// an IM message may each run an agent, so they get [`AGENT_REQUEST_TIMEOUT`].
pub fn timeout_of(kind: &str) -> Duration {
    if kind == AI_CHAT || kind == IM_HANDLE {
        AGENT_REQUEST_TIMEOUT
    } else {
        timeout::HOST
    }
}
