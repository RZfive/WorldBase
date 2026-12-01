//! `/api/system`: one route, and what it returns is all the host's to say.

use std::sync::Arc;

use axum::http::StatusCode;
use axum::response::Response;

use crate::dispatch::{App, Req};
use crate::routing::{route, Seg};
use crate::{request, respond};

pub(crate) async fn route(app: &Arc<App>, req: &Req, rest: &str) -> Option<Response> {
    route!(req, rest, GET, [Seg::Fixed("status")], |_params| status(
        app
    ));
    None
}

async fn status(app: &App) -> Response {
    match app.ask(request::SYSTEM_STATUS, serde_json::json!({})).await {
        Ok(snapshot) if snapshot.is_object() => respond::json(StatusCode::OK, &snapshot),
        Ok(_) => app.unusable(request::SYSTEM_STATUS),
        Err(failure) => app.host_failed(request::SYSTEM_STATUS, failure),
    }
}
