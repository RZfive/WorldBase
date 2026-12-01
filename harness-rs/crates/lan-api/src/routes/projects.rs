//! `/api/projects`: the project routes. Each of them asks the rest of the harness, in
//! process, for a `project.*` method. The routes check nothing themselves, as they
//! never did: whether a path leaves the project, whether a project exists and whether
//! SQL is any good is for the method to say, and it says it in the error text.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::http::StatusCode;
use axum::response::Response;
use futures::stream::{FuturesUnordered, StreamExt};
use futures::task::noop_waker_ref;
use serde_json::{json, Map, Value};

use crate::dispatch::{error, number, spread, truthy, App, Req};
use crate::respond;
use crate::routes::{param, parse_int_or, records_from_unknown};
use crate::routing::{route, Seg};

pub(crate) async fn route(app: &Arc<App>, req: &Req, rest: &str) -> Option<Response> {
    route!(req, rest, GET, [], |_params| list(app));
    route!(req, rest, GET, [Seg::Param], |params| get(
        app,
        param(params, 0)
    ));
    route!(
        req,
        rest,
        GET,
        [Seg::Param, Seg::Fixed("files")],
        |params| { tree(app, param(params, 0)) }
    );
    route!(
        req,
        rest,
        GET,
        [Seg::Param, Seg::Fixed("files"), Seg::Wildcard],
        |params| { read(app, param(params, 0), param(params, 1)) }
    );
    route!(
        req,
        rest,
        PUT,
        [Seg::Param, Seg::Fixed("files"), Seg::Wildcard],
        |params| { write(app, req, param(params, 0), param(params, 1)) }
    );
    route!(
        req,
        rest,
        POST,
        [Seg::Param, Seg::Fixed("start")],
        |params| { start(app, param(params, 0)) }
    );
    route!(
        req,
        rest,
        POST,
        [Seg::Param, Seg::Fixed("stop")],
        |params| { stop(app, param(params, 0)) }
    );
    route!(
        req,
        rest,
        GET,
        [Seg::Param, Seg::Fixed("status")],
        |params| { status(app, param(params, 0)) }
    );
    route!(req, rest, GET, [Seg::Param, Seg::Fixed("logs")], |params| {
        logs(app, req, param(params, 0))
    });
    route!(
        req,
        rest,
        POST,
        [Seg::Param, Seg::Fixed("data"), Seg::Fixed("query")],
        |params| { data_query(app, req, param(params, 0)) }
    );
    route!(
        req,
        rest,
        GET,
        [Seg::Param, Seg::Fixed("data"), Seg::Fixed("summary")],
        |params| { data_summary(app, param(params, 0)) }
    );
    route!(
        req,
        rest,
        GET,
        [Seg::Param, Seg::Fixed("data"), Seg::Fixed("schema")],
        |params| { data_schema(app, param(params, 0)) }
    );
    route!(
        req,
        rest,
        GET,
        [Seg::Param, Seg::Fixed("data"), Seg::Fixed("tables")],
        |params| { data_tables(app, param(params, 0)) }
    );
    route!(
        req,
        rest,
        POST,
        [
            Seg::Param,
            Seg::Fixed("data"),
            Seg::Fixed("records"),
            Seg::Fixed("query")
        ],
        |params| records_query(app, req, param(params, 0))
    );
    route!(
        req,
        rest,
        POST,
        [
            Seg::Param,
            Seg::Fixed("data"),
            Seg::Fixed("records"),
            Seg::Fixed("save")
        ],
        |params| records_save(app, req, param(params, 0))
    );
    route!(
        req,
        rest,
        GET,
        [Seg::Param, Seg::Fixed("analyze")],
        |params| { analyze(app, param(params, 0)) }
    );
    None
}

/// A route's outcome as its response: the value with `200`, or the error text with
/// the status the route always used for errors.
fn answer(failure: StatusCode, outcome: Result<Value, String>) -> Response {
    match outcome {
        Ok(value) => respond::json(StatusCode::OK, &value),
        Err(message) => error(failure, &message),
    }
}

/// Adds `field` of the request body to the parameters when the body has it, whatever
/// it is; a field the body does not have is left out, as `JSON.stringify` left out
/// `undefined`.
fn forward_body_field(params: &mut Value, req: &Req, field: &str) {
    if let (Some(object), Some(value)) = (params.as_object_mut(), req.body_field(field)) {
        object.insert(field.to_owned(), value.clone());
    }
}

/// `native.<field>` inside the route's `try`: the field of whatever the harness answered,
/// and nothing when the answer has no such field. `null` has none at all, and reading one
/// was the error the route then reported, in the engine's words.
fn field<'a>(native: &'a Value, field: &str) -> Result<Option<&'a Value>, String> {
    if native.is_null() {
        return Err(format!(
            "Cannot read properties of null (reading '{field}')"
        ));
    }
    Ok(native.get(field))
}

async fn list(app: &App) -> Response {
    let outcome = async {
        let native = app.call("project.list", json!({})).await?;
        let projects = records_from_unknown(field(&native, "projects")?);

        // One `project.status` per project that has an id. Every call is started before one
        // of them is waited for, as `Promise.all` started all of them; the first failure is
        // then the route's, and the others are not waited for.
        let mut statuses: Vec<Option<Result<Value, String>>> = vec![None; projects.len()];
        let mut waiting: FuturesUnordered<StatusCall<'_>> = FuturesUnordered::new();
        for (index, project) in projects.iter().enumerate() {
            let mut call = status_of(app, index, project);
            match started(&mut call) {
                // Answered on the spot, as a harness in process can be.
                Poll::Ready((index, status)) => statuses[index] = status,
                // It goes on waiting under the stream's own waker, which each poll of it
                // takes in the place of this one.
                Poll::Pending => waiting.push(call),
            }
        }
        while let Some((index, status)) = waiting.next().await {
            statuses[index] = status;
        }
        if let Some(message) = statuses
            .iter()
            .flatten()
            .find_map(|status| status.as_ref().err())
        {
            return Err(message.clone());
        }

        let projects: Vec<Value> = projects
            .into_iter()
            .zip(statuses)
            .map(|(mut project, status)| {
                if let Some(Ok(status)) = status {
                    project.insert("runtime".to_owned(), status);
                }
                Value::Object(project)
            })
            .collect();
        Ok(json!({ "projects": projects }))
    }
    .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

/// One `project.status` call of the list, ending with the index of its project.
type StatusCall<'a> =
    Pin<Box<dyn Future<Output = (usize, Option<Result<Value, String>>)> + Send + 'a>>;

/// Polls a call once, to start it. The waker it is polled with does nothing: the stream it
/// goes on waiting in polls it again with one of its own before anything else is waited for.
fn started(call: &mut StatusCall<'_>) -> Poll<(usize, Option<Result<Value, String>>)> {
    call.as_mut()
        .poll(&mut Context::from_waker(noop_waker_ref()))
}

/// The `project.status` call for the project at `index`: nothing is asked for a project
/// that has no id to ask with.
fn status_of<'a>(app: &'a App, index: usize, project: &Map<String, Value>) -> StatusCall<'a> {
    let id = match project.get("id") {
        Some(Value::String(id)) if !id.is_empty() => Some(id.clone()),
        _ => None,
    };
    Box::pin(async move {
        let status = match id {
            Some(id) => Some(app.call("project.status", json!({ "projectId": id })).await),
            None => None,
        };
        (index, status)
    })
}

async fn get(app: &App, project_id: &str) -> Response {
    let params = json!({ "projectId": project_id });
    let outcome = async {
        let (meta, status) = tokio::join!(
            app.call("project.get", params.clone()),
            app.call("project.status", params),
        );
        let mut project = spread(&meta?);
        project.insert("runtime".to_owned(), status?);
        Ok(Value::Object(project))
    }
    .await;
    // This route reported every failure as "not found", a missing status included.
    answer(StatusCode::NOT_FOUND, outcome)
}

async fn tree(app: &App, project_id: &str) -> Response {
    let outcome = async {
        let files = app
            .call("project.tree", json!({ "projectId": project_id }))
            .await?;
        Ok(json!({ "files": files }))
    }
    .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

async fn read(app: &App, project_id: &str, file_path: &str) -> Response {
    let outcome = async {
        let native = app
            .call(
                "project.file.read",
                json!({ "projectId": project_id, "filePath": file_path }),
            )
            .await?;
        match field(&native, "content")? {
            Some(Value::String(content)) => Ok(json!({ "path": file_path, "content": content })),
            _ => Err("Rust project read returned no content".to_owned()),
        }
    }
    .await;
    answer(StatusCode::NOT_FOUND, outcome)
}

async fn write(app: &App, req: &Req, project_id: &str, file_path: &str) -> Response {
    let outcome = async {
        let mut params = json!({ "projectId": project_id, "filePath": file_path });
        forward_body_field(&mut params, req, "content");
        app.call("project.file.write", params).await?;
        Ok(json!({ "success": true, "path": file_path }))
    }
    .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

/// `project.dev.start` without installing first; when that fails because dependencies
/// are missing, installs them and starts again.
async fn start_project(app: &App, project_id: &str) -> Result<Value, String> {
    let start = |install: bool| {
        app.call(
            "project.dev.start",
            json!({ "project": project_id, "install": install }),
        )
    };
    let failure = match start(false).await {
        Ok(native) => return Ok(native),
        Err(failure) => failure,
    };
    let lower = failure.to_lowercase();
    if !lower.contains("next not installed") && !lower.contains("node_modules") {
        return Err(failure);
    }
    start(true).await?;
    start(false).await
}

async fn start(app: &App, project_id: &str) -> Response {
    let outcome = async {
        let native = start_project(app, project_id).await?;
        let port = field(&native, "port")?.filter(|port| port.is_number());
        let mut out = spread(&native);
        out.insert("projectId".to_owned(), json!(project_id));
        // `port` was either a number or `undefined`, which `JSON.stringify` left out. In
        // both cases it replaced whatever the answer said under that name.
        out.remove("port");
        if let Some(port) = port {
            out.insert("port".to_owned(), port.clone());
        }
        let status = match native.get("status") {
            Some(Value::String(status)) if !status.trim().is_empty() => status.clone(),
            _ => "starting".to_owned(),
        };
        out.insert("status".to_owned(), Value::String(status));
        Ok(Value::Object(out))
    }
    .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

async fn stop(app: &App, project_id: &str) -> Response {
    let outcome = async {
        let native = app
            .call("project.dev.stop", json!({ "project": project_id }))
            .await?;
        let mut out = spread(&native);
        out.insert("projectId".to_owned(), json!(project_id));
        let status = if field(&native, "stopped")? == Some(&Value::Bool(true)) {
            "stopped"
        } else {
            "not_running"
        };
        out.insert("status".to_owned(), json!(status));
        Ok(Value::Object(out))
    }
    .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

async fn status(app: &App, project_id: &str) -> Response {
    let outcome = app
        .call("project.status", json!({ "projectId": project_id }))
        .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

async fn logs(app: &App, req: &Req, project_id: &str) -> Response {
    let outcome = async {
        let lines = parse_int_or(req.query.get("lines"), 50.0);
        let native = app
            .call(
                "project.logs",
                json!({ "projectId": project_id, "lines": number(lines) }),
            )
            .await?;
        let logs = field(&native, "logs")?
            .filter(|logs| logs.is_array())
            .cloned()
            .unwrap_or_else(|| json!([]));
        Ok(json!({ "logs": logs }))
    }
    .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

async fn data_query(app: &App, req: &Req, project_id: &str) -> Response {
    let outcome = async {
        let mut params = json!({ "projectId": project_id });
        forward_body_field(&mut params, req, "sql");
        let rows = app.call("project.data.query", params).await?;
        Ok(json!({ "rows": rows_only(records_from_unknown(Some(&rows))) }))
    }
    .await;
    answer(StatusCode::BAD_REQUEST, outcome)
}

async fn data_summary(app: &App, project_id: &str) -> Response {
    let outcome = app
        .call("project.data.summary", json!({ "projectId": project_id }))
        .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

async fn data_schema(app: &App, project_id: &str) -> Response {
    let outcome = async {
        let schema = app
            .call("project.data.schema", json!({ "projectId": project_id }))
            .await?;
        Ok(json!({ "schema": schema }))
    }
    .await;
    answer(StatusCode::BAD_REQUEST, outcome)
}

async fn data_tables(app: &App, project_id: &str) -> Response {
    let outcome = async {
        let native = app
            .call("project.data.tables", json!({ "projectId": project_id }))
            .await?;
        let tables = field(&native, "tables")?
            .and_then(Value::as_array)
            .map(|tables| {
                tables
                    .iter()
                    .filter(|table| table.is_string())
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(json!({ "tables": tables }))
    }
    .await;
    answer(StatusCode::BAD_REQUEST, outcome)
}

async fn records_query(app: &App, req: &Req, project_id: &str) -> Response {
    let outcome = async {
        let mut params = json!({ "projectId": project_id });
        for field in [
            "table",
            "filters",
            "limit",
            "offset",
            "orderBy",
            "orderDirection",
            "columns",
        ] {
            forward_body_field(&mut params, req, field);
        }
        let rows = app.call("project.data.records.query", params).await?;
        Ok(json!({ "rows": rows_only(records_from_unknown(Some(&rows))) }))
    }
    .await;
    answer(StatusCode::BAD_REQUEST, outcome)
}

async fn records_save(app: &App, req: &Req, project_id: &str) -> Response {
    let outcome = async {
        // `records || (record ? [record] : [])`
        let records = match req.body_field("records").filter(|records| truthy(records)) {
            Some(records) => records.clone(),
            None => match req.body_field("record").filter(|record| truthy(record)) {
                Some(record) => json!([record]),
                None => json!([]),
            },
        };
        let mut params = json!({ "projectId": project_id, "records": records });
        for field in ["table", "mode"] {
            forward_body_field(&mut params, req, field);
        }
        let result = app.call("project.data.records.save", params).await?;
        // The result's own `success`, should it have one, wins.
        let mut out = Map::from_iter([("success".to_owned(), Value::Bool(true))]);
        out.extend(spread(&result));
        Ok(Value::Object(out))
    }
    .await;
    answer(StatusCode::BAD_REQUEST, outcome)
}

async fn analyze(app: &App, project_id: &str) -> Response {
    let outcome = app
        .call("project.analyze", json!({ "projectId": project_id }))
        .await;
    answer(StatusCode::INTERNAL_SERVER_ERROR, outcome)
}

/// `recordsFromUnknown` as a JSON array.
fn rows_only(records: Vec<Map<String, Value>>) -> Value {
    Value::Array(records.into_iter().map(Value::Object).collect())
}
