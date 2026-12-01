//! `/api/im`: the HTTP half of the IM gateway. Matching the route, decoding the path,
//! and parsing the query string and the body are done here. What a message means is
//! the host's business (its bindings, its signature checks, its replies), so the whole
//! request is handed over and the host's answer is sent as given.

use std::sync::Arc;

use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use base64::Engine as _;
use serde_json::{json, Map, Value};

use crate::dispatch::{App, Req};
use crate::request;
use crate::respond;
use crate::routes::param;
use crate::routing::{route, Seg};

/// What Express's `res.send` chose for a string: `text/html; charset=utf-8`.
const DEFAULT_CONTENT_TYPE: &str = "text/html; charset=utf-8";

pub(crate) async fn route(app: &Arc<App>, req: &Req, rest: &str) -> Option<Response> {
    route!(
        req,
        rest,
        GET,
        [Seg::Fixed("webhook"), Seg::Param, Seg::Optional],
        |params| webhook(app, req, params)
    );
    route!(
        req,
        rest,
        POST,
        [Seg::Fixed("webhook"), Seg::Param, Seg::Optional],
        |params| webhook(app, req, params)
    );
    route!(
        req,
        rest,
        POST,
        [Seg::Fixed("openclaw"), Seg::Optional],
        |params| openclaw(app, req, params)
    );
    route!(req, rest, GET, [Seg::Fixed("health")], |_params| health(
        app, req
    ));
    None
}

async fn webhook(app: &App, req: &Req, params: &[String]) -> Response {
    forward(
        app,
        req,
        "webhook",
        Some(param(params, 0)),
        Some(param(params, 1)),
    )
    .await
}

async fn openclaw(app: &App, req: &Req, params: &[String]) -> Response {
    forward(app, req, "openclaw", Some("custom"), Some(param(params, 0))).await
}

async fn health(app: &App, req: &Req) -> Response {
    forward(app, req, "health", None, None).await
}

/// Hands the request to the host as `lanApi.im.handle` and sends what it answers.
/// `binding_id` is empty when the path had none.
async fn forward(
    app: &App,
    req: &Req,
    route: &str,
    connector_type: Option<&str>,
    binding_id: Option<&str>,
) -> Response {
    let mut payload = Map::new();
    payload.insert("route".to_owned(), json!(route));
    // `HEAD` stays `HEAD`: the gateway's own handlers saw `req.method` as it was.
    payload.insert("method".to_owned(), json!(req.method.as_str()));
    if let Some(connector_type) = connector_type {
        payload.insert("connectorType".to_owned(), json!(connector_type));
    }
    if let Some(binding_id) = binding_id.filter(|binding_id| !binding_id.is_empty()) {
        payload.insert("bindingId".to_owned(), json!(binding_id));
    }
    // The query as Express parsed it, which is what `req.query` was.
    payload.insert("query".to_owned(), req.query.clone());
    payload.insert("search".to_owned(), Value::String(req.search.clone()));
    payload.insert("headers".to_owned(), headers_as_host_saw(&req.headers));
    payload.insert("body".to_owned(), req.body.value.clone());
    if let Some(raw) = &req.body.raw {
        let raw = base64::engine::general_purpose::STANDARD.encode(raw);
        payload.insert("rawBody".to_owned(), Value::String(raw));
    }

    match app.ask(request::IM_HANDLE, Value::Object(payload)).await {
        Ok(answer) => render(&answer).unwrap_or_else(|| app.unusable(request::IM_HANDLE)),
        Err(failure) => app.host_failed(request::IM_HANDLE, failure),
    }
}

/// The host's `{ status, body, contentType? }` as a response; `None` when it is not
/// something a response can be made of.
fn render(answer: &Value) -> Option<Response> {
    let status = answer.get("status")?.as_u64()?;
    if !(100..=999).contains(&status) {
        return None;
    }
    let status = StatusCode::from_u16(status as u16).ok()?;
    let body = answer.get("body")?;
    match body {
        Value::String(text) => respond::send(status, content_type(answer)?.as_str(), text.clone()),
        _ => Some(respond::json(status, body)),
    }
}

fn content_type(answer: &Value) -> Option<String> {
    match answer.get("contentType") {
        None => Some(DEFAULT_CONTENT_TYPE.to_owned()),
        Some(Value::String(content_type)) => Some(content_type.clone()),
        Some(_) => None,
    }
}

/// Every request header, by its lower-case name, with the value the host's `req.header(name)`
/// read: the first line alone for the names Node kept that way, the lines joined for the rest.
fn headers_as_host_saw(headers: &HeaderMap) -> Value {
    let seen = headers
        .keys()
        .map(|name| {
            (
                name.as_str().to_owned(),
                json!(crate::proxy::as_text(headers, name).unwrap_or_default()),
            )
        })
        .collect();
    Value::Object(seen)
}
