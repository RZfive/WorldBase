//! `/api/ai`: the AI routes. The engines and the settings are the host's, so every
//! route here is a request to the host and the route only checks what it always did.

use std::sync::Arc;

use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{json, Map, Value};

use crate::dispatch::{error, App, Req};
use crate::routing::{route, Seg};
use crate::{request, respond};

pub(crate) async fn route(app: &Arc<App>, req: &Req, rest: &str) -> Option<Response> {
    route!(req, rest, POST, [Seg::Fixed("chat")], |_params| chat(
        app, req
    ));
    route!(req, rest, GET, [Seg::Fixed("tools")], |_params| tools(app));
    route!(req, rest, POST, [Seg::Fixed("configure")], |_params| {
        configure(app, req)
    });
    route!(req, rest, GET, [Seg::Fixed("settings")], |_params| {
        get_settings(app)
    });
    route!(req, rest, POST, [Seg::Fixed("settings")], |_params| {
        save_settings(app, req)
    });
    None
}

async fn chat(app: &App, req: &Req) -> Response {
    let Some(Value::Array(messages)) = req.body_field("messages") else {
        return error(StatusCode::BAD_REQUEST, "messages array is required");
    };
    // Whatever the chat returns is the response, a missing reply included.
    match app
        .ask(request::AI_CHAT, json!({ "messages": messages }))
        .await
    {
        Ok(answer) => respond::json(StatusCode::OK, &answer),
        Err(failure) => app.host_failed(request::AI_CHAT, failure),
    }
}

async fn tools(app: &App) -> Response {
    match app.ask(request::AI_TOOLS, json!({})).await {
        Ok(Value::Array(tools)) => respond::json(StatusCode::OK, &json!({ "tools": tools })),
        Ok(_) => app.unusable(request::AI_TOOLS),
        Err(failure) => app.host_failed(request::AI_TOOLS, failure),
    }
}

async fn configure(app: &App, req: &Req) -> Response {
    let config = fields_as_they_are(req, &["apiKey", "baseUrl", "model"]);
    match app.ask(request::AI_CONFIGURE, config).await {
        Ok(_) => respond::json(StatusCode::OK, &json!({ "success": true })),
        Err(failure) => app.host_failed(request::AI_CONFIGURE, failure),
    }
}

async fn get_settings(app: &App) -> Response {
    match app.ask(request::AI_SETTINGS_GET, json!({})).await {
        Ok(settings) if settings.is_object() => respond::json(StatusCode::OK, &settings),
        Ok(_) => app.unusable(request::AI_SETTINGS_GET),
        Err(failure) => app.host_failed(request::AI_SETTINGS_GET, failure),
    }
}

async fn save_settings(app: &App, req: &Req) -> Response {
    // Only strings are settings; anything else in the body is as good as absent.
    let mut config = Map::new();
    for field in ["apiKey", "baseUrl", "model"] {
        if let Some(Value::String(value)) = req.body_field(field) {
            config.insert(field.to_owned(), Value::String(value.clone()));
        }
    }
    match app
        .ask(request::AI_SETTINGS_SAVE, Value::Object(config))
        .await
    {
        Ok(_) => respond::json(StatusCode::OK, &json!({ "success": true })),
        Err(failure) => app.host_failed(request::AI_SETTINGS_SAVE, failure),
    }
}

/// The listed fields of the request body with whatever values they have. The result is
/// always an object, so the host can tell "no body" from a body that is not one.
fn fields_as_they_are(req: &Req, fields: &[&str]) -> Value {
    let mut out = Map::new();
    for field in fields {
        if let Some(value) = req.body_field(field) {
            out.insert((*field).to_owned(), value.clone());
        }
    }
    Value::Object(out)
}
