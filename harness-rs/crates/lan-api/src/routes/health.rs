//! `/api/health`: the one route nothing else is needed for.

use axum::http::StatusCode;
use axum::response::Response;

use crate::respond;

/// `{"status":"ok","timestamp":"<now>"}`.
pub(crate) fn get() -> Response {
    let timestamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    respond::json(
        StatusCode::OK,
        &serde_json::json!({ "status": "ok", "timestamp": timestamp }),
    )
}
