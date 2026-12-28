//! Sending to another instance, and reading what it answers; and, when
//! another instance says where it is, whether that is somewhere a request may
//! be sent to.
//!
//! The channel does the talking: this only says where a request goes, hands
//! over the token, and turns an answer that is not what was asked for into
//! the words a person reads.

use serde_json::Value;
use worldbase_lan::channel::{api, PeerRequest};

use super::{encode_uri_component, Shared};
use crate::error::{code, GroupError, GroupResult};
use crate::messages as msg;
use crate::types::REMOTE_TIMEOUT_MS;

/// Why another instance did not do what was asked, in words to show: its own
/// refusal (`HTTP 400: …`), or why it could not be reached at all.
pub(crate) type RemoteError = String;

/// The same failure with more than its words: the status of the answer, for a
/// caller that acts on what the other instance said by its status and not
/// only on what a person reads of it.
#[derive(Debug, Clone)]
pub(crate) struct Refused {
    /// What the [`RemoteError`] of this failure says, word for word.
    pub(crate) said: String,
    /// The status of the answer, when there was one. `None` when there was
    /// none: the other instance could not be reached, or the channel would
    /// not send to it.
    pub(crate) status: Option<u16>,
}

/// A failure with no answer behind it.
fn unanswered(said: String) -> Refused {
    Refused { said, status: None }
}

/// A request that failed to get a usable answer, for the host.
pub(crate) fn remote(error: RemoteError) -> GroupError {
    GroupError::unavailable(error)
}

/// Whether `url` is somewhere this instance may reach another one at, by the
/// channel's own rule for where a request may be sent.
///
/// Asked for when an address arrives, with an invitation, a request to join,
/// or a roster row. The channel would refuse to send to it anyway; refusing
/// it here keeps an address nothing can ever reach out of the inbox and the
/// roster, where the person would only find it refused each time they tried.
/// The words are the channel's, which are the ones the window has always
/// shown for an address.
pub(crate) fn check_address(url: &str) -> GroupResult<()> {
    api::assert_lan_url(url)
        .map(|_| ())
        .map_err(|error| GroupError::new(code::REFUSED, error.to_string()))
}

impl Shared {
    /// Sends a request and returns the JSON it was answered with. Any other
    /// status is a failure, as the TypeScript client made it.
    pub(crate) async fn send(&self, request: PeerRequest) -> Result<Value, RemoteError> {
        self.ask(request).await.map_err(|refused| refused.said)
    }

    /// [`Self::send`], with the status of an answer that refused kept apart
    /// from its words. For reading a group again, where the status is what
    /// the other instance said of the group itself.
    pub(crate) async fn ask(&self, request: PeerRequest) -> Result<Value, Refused> {
        // Nothing is sent without saying which instance it is for: the
        // channel has to prove that it reached that one before anything of
        // the request leaves.
        if request.peer_id.is_empty() {
            return Err(unanswered(msg::NO_PEER_ID.to_string()));
        }
        let Some(channel) = self.channel() else {
            return Err(unanswered(msg::CHANNEL_NOT_STARTED.to_string()));
        };
        if !crate::routes::authorized(channel.as_ref(), &request) {
            return Err(unanswered("对方已离线或不在该群的设备授权范围".to_string()));
        }
        let response = channel
            .send(request)
            .await
            .map_err(|error| unanswered(error.to_string()))?;
        if !(200..300).contains(&response.status) {
            return Err(refused(response.status, &response.body));
        }
        Ok(response.body)
    }

    /// `POST` to another instance. `peer_id` is the instance the request is
    /// for, which is also who the other side sees as the sender.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn post_json(
        &self,
        base_url: &str,
        path: String,
        body: Value,
        peer_id: &str,
        access_token: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> Result<Value, RemoteError> {
        self.send(PeerRequest {
            peer_id: peer_id.to_string(),
            base_url: base_url.to_string(),
            method: "POST".to_string(),
            path,
            access_token: access_token.map(str::to_string),
            body: Some(body),
            timeout_ms: timeout_ms.or(Some(REMOTE_TIMEOUT_MS)),
            // Only the channel fills this in, on a request that comes in.
            sender_safety_code: None,
        })
        .await
    }

    /// `GET` from another instance.
    pub(crate) async fn get_json(
        &self,
        base_url: &str,
        path: String,
        peer_id: &str,
        access_token: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> Result<Value, RemoteError> {
        self.read_json(base_url, path, peer_id, access_token, timeout_ms)
            .await
            .map_err(|refused| refused.said)
    }

    /// [`Self::get_json`], with the status of an answer that refused kept
    /// apart from its words.
    pub(crate) async fn read_json(
        &self,
        base_url: &str,
        path: String,
        peer_id: &str,
        access_token: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> Result<Value, Refused> {
        self.ask(PeerRequest {
            peer_id: peer_id.to_string(),
            base_url: base_url.to_string(),
            method: "GET".to_string(),
            path,
            access_token: access_token.map(str::to_string),
            body: None,
            timeout_ms: timeout_ms.or(Some(REMOTE_TIMEOUT_MS)),
            sender_safety_code: None,
        })
        .await
    }

    /// `/api/online-groups` and what follows, with the group's id escaped.
    pub(crate) fn group_path(group_id: &str, rest: &str) -> String {
        format!(
            "/api/online-groups/{}{rest}",
            encode_uri_component(group_id)
        )
    }
}

/// What the other instance said, in the form `HTTP <status>: <detail>`.
fn refused(status: u16, body: &Value) -> Refused {
    let detail = match body {
        Value::Object(fields) if fields.contains_key("error") => js_string(&fields["error"]),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    Refused {
        said: format!("HTTP {status}: {}", crate::text::cut(&detail, 300)),
        status: Some(status),
    }
}

/// `String(value)` in JavaScript, for a value that arrived over the network.
pub(crate) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => match number.as_f64() {
            Some(number) => js_number(number),
            None => number.to_string(),
        },
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// How JavaScript prints a number, which is not how Rust does above a
/// million million and below a millionth.
fn js_number(number: f64) -> String {
    if !number.is_finite() {
        return if number.is_nan() {
            "NaN".to_string()
        } else if number > 0.0 {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    let magnitude = number.abs();
    if number == 0.0 || (1e-6..1e21).contains(&magnitude) {
        // Rust prints the shortest digits that read back as the same number,
        // as JavaScript does; a whole number just loses its `.0`.
        let plain = format!("{number}");
        return match plain.strip_suffix(".0") {
            Some(whole) => whole.to_string(),
            None => plain,
        };
    }
    let scientific = format!("{number:e}");
    match scientific.split_once('e') {
        Some((digits, exponent)) if !exponent.starts_with('-') => {
            format!("{digits}e+{exponent}")
        }
        _ => scientific,
    }
}
