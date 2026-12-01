//! `/api/projects`: the sixteen routes, each one a request to the harness's `project.*`
//! methods, and each one saying what the harness said.

use axum::http::Method;
use serde_json::{json, Value};

use super::support::*;

/// What `project.status` says of a project that runs on port 3000.
fn running() -> Value {
    json!({ "status": "running", "port": 3000 })
}

/// Sends `body` as JSON with `method` and reads the whole answer.
async fn json_request(api: &TestApi, method: Method, target: &str, body: &str) -> Answer {
    api.send(
        api.client()
            .request(method, api.url(target))
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(body.to_owned()),
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_list_carries_each_projects_runtime() {
    let api = TestApi::start().await;
    // What the routes read: `native.projects`, and only its elements that are objects.
    api.harness.on(
        "project.list",
        json!({
            "projects": [
                { "id": "a", "name": "A", "path": "/p/a" },
                { "name": "No id" },
                { "id": "", "name": "Empty id" },
                "not an object",
                7,
                { "id": 5, "name": "Numeric id" },
                null
            ]
        }),
    );
    // One `project.status` per project with a non-empty string id, all asked at once.
    api.harness.on(
        "project.status",
        json!({ "status": "running", "port": 3000 }),
    );
    let answer = api.get("/api/projects").await;
    assert_json(
        &answer,
        200,
        &json!({ "projects": [
            { "id": "a", "name": "A", "path": "/p/a", "runtime": { "status": "running", "port": 3000 } },
            { "name": "No id" },
            { "id": "", "name": "Empty id" },
            { "id": 5, "name": "Numeric id" }
        ] }),
    );
    assert_eq!(
        api.harness.calls.names(),
        ["project.list", "project.status"]
    );
    assert_calls(
        &api.harness.calls,
        &[
            ("project.list", json!({})),
            ("project.status", json!({ "projectId": "a" })),
        ],
    );

    // An answer with no list of projects, or one of nothing, asks nothing more.
    for without in [
        json!({}),
        json!("no projects here"),
        json!({ "projects": [] }),
    ] {
        api.harness.calls.clear();
        api.harness.on("project.list", without);
        let answer = api.get("/api/projects").await;
        assert_json(&answer, 200, &json!({ "projects": [] }));
        assert_calls(&api.harness.calls, &[("project.list", json!({}))]);
    }

    // `null` is not an object to read `projects` off, and the route said so.
    api.harness.calls.clear();
    api.harness.on("project.list", json!(null));
    let answer = api.get("/api/projects").await;
    assert_error(
        &answer,
        500,
        "Cannot read properties of null (reading 'projects')",
    );
    assert_calls(&api.harness.calls, &[("project.list", json!({}))]);
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_list_fails_when_the_harness_does() {
    let api = TestApi::start().await;
    api.harness
        .on("project.list", "project not found: missing-app");
    let answer = api.get("/api/projects").await;
    assert_error(&answer, 500, "project not found: missing-app");
    assert_calls(&api.harness.calls, &[("project.list", json!({}))]);

    // A status that cannot be had fails the whole list. Every project was asked for its
    // status, as all of them were started at once.
    api.harness.calls.clear();
    api.harness.on(
        "project.list",
        json!({ "projects": [{ "id": "a" }, { "id": "b" }, { "id": "c" }] }),
    );
    api.harness
        .on("project.status", json!({ "status": "running" }));
    api.harness.on("project.status", "runtime unavailable");
    api.harness
        .on("project.status", json!({ "status": "running" }));
    let answer = api.get("/api/projects").await;
    assert_error(&answer, 500, "runtime unavailable");
    assert_eq!(
        in_order(api.harness.calls.named("project.status")),
        in_order(vec![
            json!({ "projectId": "a" }),
            json!({ "projectId": "b" }),
            json!({ "projectId": "c" }),
        ])
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn details_carry_the_runtime_and_every_failure_is_not_found() {
    let api = TestApi::start().await;
    api.harness.on(
        "project.get",
        json!({ "id": "a", "name": "A", "path": "/p/a" }),
    );
    api.harness.on("project.status", running());
    let answer = api.get("/api/projects/a").await;
    assert_json(
        &answer,
        200,
        &json!({ "id": "a", "name": "A", "path": "/p/a", "runtime": { "status": "running", "port": 3000 } }),
    );
    assert_calls(
        &api.harness.calls,
        &[
            ("project.get", json!({ "projectId": "a" })),
            ("project.status", json!({ "projectId": "a" })),
        ],
    );

    // The project is not there; the runtime is not there.
    api.harness.calls.clear();
    api.harness
        .on("project.get", "project not found: missing-app");
    api.harness
        .on("project.status", json!({ "status": "stopped" }));
    let answer = api.get("/api/projects/missing-app").await;
    assert_error(&answer, 404, "project not found: missing-app");
    assert_calls(
        &api.harness.calls,
        &[
            ("project.get", json!({ "projectId": "missing-app" })),
            ("project.status", json!({ "projectId": "missing-app" })),
        ],
    );
    api.harness.calls.clear();
    api.harness.on("project.get", json!({ "id": "a" }));
    api.harness.on("project.status", "runtime unavailable");
    let answer = api.get("/api/projects/a").await;
    assert_error(&answer, 404, "runtime unavailable");

    // The harness timing out is a failure like any other.
    api.harness.calls.clear();
    api.harness
        .on("project.get", "Rust harness request timed out: project.get");
    api.harness
        .on("project.status", json!({ "status": "stopped" }));
    let answer = api.get("/api/projects/a").await;
    assert_error(&answer, 404, "Rust harness request timed out: project.get");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_file_tree_is_the_harnesss_answer() {
    let api = TestApi::start().await;
    // The whole answer, whatever it is, under `files`.
    let tree = json!([{ "name": "src", "type": "dir" }]);
    api.harness.on("project.tree", tree.clone());
    let answer = api.get("/api/projects/a/files").await;
    assert_json(&answer, 200, &json!({ "files": tree }));
    assert_calls(
        &api.harness.calls,
        &[("project.tree", json!({ "projectId": "a" }))],
    );

    let tree = json!({ "files": [{ "name": "src", "type": "dir" }], "truncated": false });
    api.harness.on("project.tree", tree.clone());
    let answer = api.get("/api/projects/a/files").await;
    assert_json(&answer, 200, &json!({ "files": tree }));

    // Even `null` is wrapped.
    api.harness.on("project.tree", json!(null));
    let answer = api.get("/api/projects/a/files").await;
    assert_json(&answer, 200, &json!({ "files": null }));

    api.harness.on("project.tree", "ENOENT: /p/a");
    let answer = api.get("/api/projects/a/files").await;
    assert_error(&answer, 500, "ENOENT: /p/a");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_is_read_through_the_harness() {
    let api = TestApi::start().await;
    api.harness
        .on("project.file.read", json!({ "content": "hello" }));
    let answer = api.get("/api/projects/a/files/src/a.ts").await;
    assert_json(
        &answer,
        200,
        &json!({ "path": "src/a.ts", "content": "hello" }),
    );
    assert_calls(
        &api.harness.calls,
        &[(
            "project.file.read",
            json!({ "projectId": "a", "filePath": "src/a.ts" }),
        )],
    );

    // The harness's own refusal, in its words.
    api.harness
        .on("project.file.read", "file not found: secret");
    let answer = api.get("/api/projects/a/files/secret").await;
    assert_error(&answer, 404, "file not found: secret");

    // An answer without a string under `content` is "no content".
    for without in [
        json!({ "content": null }),
        json!({ "content": 5 }),
        json!({ "path": "x" }),
        json!([]),
        json!("x"),
    ] {
        api.harness.on("project.file.read", without.clone());
        let answer = api.get("/api/projects/a/files/x").await;
        assert_error(&answer, 404, "Rust project read returned no content");
    }

    // `null` is the one answer with no fields to look at, and the route said that instead.
    api.harness.on("project.file.read", json!(null));
    let answer = api.get("/api/projects/a/files/x").await;
    assert_error(
        &answer,
        404,
        "Cannot read properties of null (reading 'content')",
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_is_written_with_whatever_content_the_body_had() {
    let api = TestApi::start().await;
    api.harness.on("project.file.write", json!({ "bytes": 3 }));
    let answer = json_request(
        &api,
        Method::PUT,
        "/api/projects/a/files/src/a.ts",
        r#"{"content":"new"}"#,
    )
    .await;
    assert_json(
        &answer,
        200,
        &json!({ "success": true, "path": "src/a.ts" }),
    );
    assert_calls(
        &api.harness.calls,
        &[(
            "project.file.write",
            json!({ "projectId": "a", "filePath": "src/a.ts", "content": "new" }),
        )],
    );

    // The answer's own fields are not looked at, and the content goes as it came.
    api.harness.on("project.file.write", json!(null));
    let answer = json_request(
        &api,
        Method::PUT,
        "/api/projects/a/files/src/a.ts",
        r#"{"content":5}"#,
    )
    .await;
    assert_json(
        &answer,
        200,
        &json!({ "success": true, "path": "src/a.ts" }),
    );
    assert_eq!(
        api.harness.calls.named("project.file.write")[1],
        json!({ "projectId": "a", "filePath": "src/a.ts", "content": 5 })
    );

    // Without `content` in the body there is none in the request.
    api.harness.on("project.file.write", json!({}));
    let answer = json_request(&api, Method::PUT, "/api/projects/a/files/src/a.ts", "{}").await;
    assert_eq!(answer.status, 200);
    assert_eq!(
        api.harness.calls.named("project.file.write")[2],
        json!({ "projectId": "a", "filePath": "src/a.ts" })
    );

    // A form body is a body too.
    api.harness.on("project.file.write", json!({}));
    let answer = api
        .send(
            api.client()
                .put(api.url("/api/projects/a/files/src/a.ts"))
                .header(
                    axum::http::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                )
                .body("content=from+form"),
        )
        .await;
    assert_eq!(answer.status, 200, "{}", answer.text());
    assert_eq!(
        api.harness.calls.named("project.file.write")[3]["content"],
        "from form"
    );

    api.harness.on(
        "project.file.write",
        "EACCES: permission denied, open '/p/a/src/a.ts'",
    );
    let answer = json_request(
        &api,
        Method::PUT,
        "/api/projects/a/files/src/a.ts",
        r#"{"content":"x"}"#,
    )
    .await;
    assert_error(
        &answer,
        500,
        "EACCES: permission denied, open '/p/a/src/a.ts'",
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn start_installs_first_when_the_dependencies_are_missing() {
    let api = TestApi::start().await;

    // Plain: start without installing.
    api.harness.on(
        "project.dev.start",
        json!({ "port": 3000, "pid": 7, "status": "running" }),
    );
    let answer = json_request(&api, Method::POST, "/api/projects/a/start", "{}").await;
    assert_json(
        &answer,
        200,
        &json!({ "port": 3000, "pid": 7, "status": "running", "projectId": "a" }),
    );
    assert_calls(
        &api.harness.calls,
        &[(
            "project.dev.start",
            json!({ "project": "a", "install": false }),
        )],
    );

    // No port that is a number: the `undefined` the route put in its place replaced the
    // answer's own port, and was left out when written. A status that is blank is filled in.
    api.harness.calls.clear();
    api.harness.on(
        "project.dev.start",
        json!({ "pid": 1, "status": "  ", "port": "3000" }),
    );
    let answer = json_request(&api, Method::POST, "/api/projects/a/start", "{}").await;
    assert_json(
        &answer,
        200,
        &json!({ "pid": 1, "projectId": "a", "status": "starting" }),
    );

    // A port that is a number, zero included, is kept as it is.
    api.harness.on(
        "project.dev.start",
        json!({ "port": 0, "status": "starting" }),
    );
    let answer = json_request(&api, Method::POST, "/api/projects/a/start", "{}").await;
    assert_json(
        &answer,
        200,
        &json!({ "port": 0, "status": "starting", "projectId": "a" }),
    );

    // `null` is no answer to read a port off.
    api.harness.on("project.dev.start", json!(null));
    let answer = json_request(&api, Method::POST, "/api/projects/a/start", "{}").await;
    assert_error(
        &answer,
        500,
        "Cannot read properties of null (reading 'port')",
    );

    // Dependencies missing: install, then start again. Either wording, in any case.
    for wording in [
        "Next not installed. Run npm install",
        "missing NODE_MODULES",
    ] {
        api.harness.calls.clear();
        api.harness.on("project.dev.start", wording);
        api.harness.on("project.dev.start", json!({ "ok": true }));
        api.harness
            .on("project.dev.start", json!({ "status": "running" }));
        let answer = json_request(&api, Method::POST, "/api/projects/a/start", "{}").await;
        assert_json_in(
            &answer,
            200,
            &json!({ "projectId": "a", "status": "running" }),
            &format!("for `{wording}`"),
        );
        assert_calls(
            &api.harness.calls,
            &[
                (
                    "project.dev.start",
                    json!({ "project": "a", "install": false }),
                ),
                (
                    "project.dev.start",
                    json!({ "project": "a", "install": true }),
                ),
                (
                    "project.dev.start",
                    json!({ "project": "a", "install": false }),
                ),
            ],
        );
    }

    // Any other failure is the route's failure, asked once.
    api.harness.calls.clear();
    api.harness.on("project.dev.start", "project not found: a");
    let answer = json_request(&api, Method::POST, "/api/projects/a/start", "{}").await;
    assert_error(&answer, 500, "project not found: a");
    assert_eq!(api.harness.calls.names(), ["project.dev.start"]);

    // And so is an install that fails.
    api.harness.on("project.dev.start", "next not installed");
    api.harness
        .on("project.dev.start", "npm ERR! code ELIFECYCLE");
    let answer = json_request(&api, Method::POST, "/api/projects/a/start", "{}").await;
    assert_error(&answer, 500, "npm ERR! code ELIFECYCLE");
    assert_eq!(api.harness.calls.named("project.dev.start").len(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_says_whether_anything_was_stopped() {
    let api = TestApi::start().await;
    api.harness
        .on("project.dev.stop", json!({ "stopped": true, "pid": 7 }));
    let answer = json_request(&api, Method::POST, "/api/projects/a/stop", "{}").await;
    assert_json(
        &answer,
        200,
        &json!({ "stopped": true, "pid": 7, "projectId": "a", "status": "stopped" }),
    );
    assert_calls(
        &api.harness.calls,
        &[("project.dev.stop", json!({ "project": "a" }))],
    );

    api.harness
        .on("project.dev.stop", json!({ "stopped": false }));
    let answer = json_request(&api, Method::POST, "/api/projects/a/stop", "{}").await;
    assert_json(
        &answer,
        200,
        &json!({ "stopped": false, "projectId": "a", "status": "not_running" }),
    );

    // `stopped` has to be exactly `true`.
    api.harness
        .on("project.dev.stop", json!({ "stopped": "yes" }));
    let answer = json_request(&api, Method::POST, "/api/projects/a/stop", "{}").await;
    assert_json(
        &answer,
        200,
        &json!({ "stopped": "yes", "projectId": "a", "status": "not_running" }),
    );

    api.harness.on("project.dev.stop", "project not found: a");
    let answer = json_request(&api, Method::POST, "/api/projects/a/stop", "{}").await;
    assert_error(&answer, 500, "project not found: a");

    api.harness.on("project.dev.stop", json!(null));
    let answer = json_request(&api, Method::POST, "/api/projects/a/stop", "{}").await;
    assert_error(
        &answer,
        500,
        "Cannot read properties of null (reading 'stopped')",
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn status_is_the_harnesss_answer() {
    let api = TestApi::start().await;
    api.harness.on("project.status", running());
    let answer = api.get("/api/projects/a/status").await;
    assert_json(&answer, 200, &running());
    assert_calls(
        &api.harness.calls,
        &[("project.status", json!({ "projectId": "a" }))],
    );

    api.harness.on("project.status", "runtime unavailable");
    let answer = api.get("/api/projects/a/status").await;
    assert_error(&answer, 500, "runtime unavailable");

    // Whatever else the harness says goes as it is.
    api.harness
        .on("project.status", json!({ "status": "stopped" }));
    let answer = api.get("/api/projects/a/status").await;
    assert_json(&answer, 200, &json!({ "status": "stopped" }));
    assert!(api.host.calls.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn logs_take_their_line_count_from_the_query_string() {
    let api = TestApi::start().await;
    // `parseInt(query.lines) || 50`: digits from the start, and 50 when there are none or zero.
    let cases = [
        ("", 50),
        ("?lines=10", 10),
        ("?lines=0", 50),
        ("?lines=abc", 50),
        ("?lines=", 50),
        ("?lines=20abc", 20),
        ("?lines=-5", -5),
        ("?lines=0x10", 16),
        ("?lines=1e3", 1),
        ("?lines=+7", 7),
        ("?lines=%2012%20", 12),
        ("?lines=3.9", 3),
        // A value that came twice is an array, and `parseInt` reads the first of it.
        ("?lines=5&lines=6", 5),
    ];
    for (query, lines) in cases {
        api.harness
            .on("project.logs", json!({ "logs": ["one", "two"] }));
        let answer = api.get(&format!("/api/projects/a/logs{query}")).await;
        assert_json_in(
            &answer,
            200,
            &json!({ "logs": ["one", "two"] }),
            &format!("for `{query}`"),
        );
        assert_eq!(
            api.harness.calls.named("project.logs").last(),
            Some(&json!({ "projectId": "a", "lines": lines })),
            "{query}"
        );
    }

    // No array of logs is no logs.
    for without in [json!({ "stdout": "x" }), json!({}), json!("x")] {
        api.harness.on("project.logs", without);
        let answer = api.get("/api/projects/a/logs").await;
        assert_json(&answer, 200, &json!({ "logs": [] }));
    }

    api.harness.on("project.logs", json!(null));
    let answer = api.get("/api/projects/a/logs").await;
    assert_error(
        &answer,
        500,
        "Cannot read properties of null (reading 'logs')",
    );

    api.harness.on("project.logs", "runtime unavailable");
    let answer = api.get("/api/projects/a/logs").await;
    assert_error(&answer, 500, "runtime unavailable");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sql_query_is_the_harnesss_to_run_and_to_refuse() {
    let api = TestApi::start().await;
    api.harness
        .on("project.data.query", json!([{ "n": 1 }, 5, null, "x", [1]]));
    let answer = json_request(
        &api,
        Method::POST,
        "/api/projects/a/data/query",
        r#"{"sql":"select 1"}"#,
    )
    .await;
    assert_json(&answer, 200, &json!({ "rows": [{ "n": 1 }] }));
    assert_calls(
        &api.harness.calls,
        &[(
            "project.data.query",
            json!({ "projectId": "a", "sql": "select 1" }),
        )],
    );

    // Not an array is no rows.
    api.harness.on("project.data.query", json!({ "rows": [] }));
    let answer = json_request(
        &api,
        Method::POST,
        "/api/projects/a/data/query",
        r#"{"sql":"select 1"}"#,
    )
    .await;
    assert_json(&answer, 200, &json!({ "rows": [] }));

    // The harness's refusal is a 400, in its words; a missing statement included.
    api.harness
        .on("project.data.query", "relation \"nope\" does not exist");
    let answer = json_request(
        &api,
        Method::POST,
        "/api/projects/a/data/query",
        r#"{"sql":"select * from nope"}"#,
    )
    .await;
    assert_error(&answer, 400, "relation \"nope\" does not exist");
    api.harness.on("project.data.query", "sql is required");
    let answer = json_request(&api, Method::POST, "/api/projects/a/data/query", "{}").await;
    assert_error(&answer, 400, "sql is required");
    assert_eq!(
        api.harness.calls.named("project.data.query").last(),
        Some(&json!({ "projectId": "a" }))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_data_summary_is_the_harnesss_answer() {
    let api = TestApi::start().await;
    let summary = json!({ "tables": 3, "rows": 120 });
    api.harness.on("project.data.summary", summary.clone());
    let answer = api.get("/api/projects/a/data/summary").await;
    assert_json(&answer, 200, &summary);
    assert_calls(
        &api.harness.calls,
        &[("project.data.summary", json!({ "projectId": "a" }))],
    );

    api.harness.on("project.data.summary", "database is locked");
    let answer = api.get("/api/projects/a/data/summary").await;
    assert_error(&answer, 500, "database is locked");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_table_schema_is_wrapped_and_its_failures_are_a_400() {
    let api = TestApi::start().await;
    api.harness
        .on("project.data.schema", json!({ "tables": {} }));
    let answer = api.get("/api/projects/a/data/schema").await;
    assert_json(&answer, 200, &json!({ "schema": { "tables": {} } }));
    assert_calls(
        &api.harness.calls,
        &[("project.data.schema", json!({ "projectId": "a" }))],
    );

    api.harness.on("project.data.schema", json!(null));
    let answer = api.get("/api/projects/a/data/schema").await;
    assert_json(&answer, 200, &json!({ "schema": null }));

    api.harness.on("project.data.schema", "database is locked");
    let answer = api.get("/api/projects/a/data/schema").await;
    assert_error(&answer, 400, "database is locked");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_table_names_are_kept() {
    let api = TestApi::start().await;
    api.harness.on(
        "project.data.tables",
        json!({ "tables": ["a", 3, { "x": 1 }, null, ["b"]] }),
    );
    let answer = api.get("/api/projects/a/data/tables").await;
    assert_json(&answer, 200, &json!({ "tables": ["a"] }));
    assert_calls(
        &api.harness.calls,
        &[("project.data.tables", json!({ "projectId": "a" }))],
    );

    for without in [json!({ "tables": "a" }), json!({}), json!([1]), json!("x")] {
        api.harness.on("project.data.tables", without);
        let answer = api.get("/api/projects/a/data/tables").await;
        assert_json(&answer, 200, &json!({ "tables": [] }));
    }

    api.harness.on("project.data.tables", "database is locked");
    let answer = api.get("/api/projects/a/data/tables").await;
    assert_error(&answer, 400, "database is locked");

    // `null` is the one answer with no `tables` to look at, and it is the route's error too.
    api.harness.on("project.data.tables", json!(null));
    let answer = api.get("/api/projects/a/data/tables").await;
    assert_error(
        &answer,
        400,
        "Cannot read properties of null (reading 'tables')",
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn records_are_queried_with_whatever_the_body_had() {
    let api = TestApi::start().await;
    api.harness.on(
        "project.data.records.query",
        json!([{ "id": 1, "name": "one" }, "not a record"]),
    );
    let body = r#"{"table":"t","limit":5,"offset":0,"filters":{"a":1},"orderBy":"id","orderDirection":"desc","columns":["a"],"extra":"not forwarded"}"#;
    let answer = json_request(
        &api,
        Method::POST,
        "/api/projects/a/data/records/query",
        body,
    )
    .await;
    assert_json(
        &answer,
        200,
        &json!({ "rows": [{ "id": 1, "name": "one" }] }),
    );
    assert_eq!(
        api.harness.calls.named("project.data.records.query"),
        vec![json!({
            "projectId": "a", "table": "t", "limit": 5, "offset": 0,
            "filters": { "a": 1 }, "orderBy": "id", "orderDirection": "desc", "columns": ["a"]
        })]
    );

    // An empty body asks for everything the harness will give.
    api.harness.on("project.data.records.query", json!([]));
    let answer = json_request(&api, Method::POST, "/api/projects/a/data/records/query", "").await;
    assert_json(&answer, 200, &json!({ "rows": [] }));
    assert_eq!(
        api.harness.calls.named("project.data.records.query")[1],
        json!({ "projectId": "a" })
    );

    api.harness
        .on("project.data.records.query", "no such table: t");
    let answer = json_request(
        &api,
        Method::POST,
        "/api/projects/a/data/records/query",
        r#"{"table":"t"}"#,
    )
    .await;
    assert_error(&answer, 400, "no such table: t");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn records_are_saved_from_records_or_the_one_record() {
    let api = TestApi::start().await;
    let cases: [(&str, Value); 4] = [
        (
            r#"{"records":[{"a":1},{"a":2}]}"#,
            json!([{ "a": 1 }, { "a": 2 }]),
        ),
        (r#"{"record":{"a":1}}"#, json!([{ "a": 1 }])),
        // An empty list is still a list, and a falsy single record is none.
        (r#"{"records":[],"record":{"a":1}}"#, json!([])),
        (r#"{"record":0}"#, json!([])),
    ];
    for (index, (body, records)) in cases.iter().enumerate() {
        api.harness.on(
            "project.data.records.save",
            json!({ "success": false, "id": 9 }),
        );
        let answer = json_request(
            &api,
            Method::POST,
            "/api/projects/a/data/records/save",
            body,
        )
        .await;
        // The harness's own `success` wins over the route's.
        assert_json_in(
            &answer,
            200,
            &json!({ "success": false, "id": 9 }),
            &format!("for `{body}`"),
        );
        assert_eq!(
            api.harness.calls.named("project.data.records.save")[index],
            json!({ "projectId": "a", "records": records }),
            "{body}"
        );
    }

    // Table and mode go along when the body has them; an answer without `success` is a success.
    api.harness
        .on("project.data.records.save", json!({ "count": 2 }));
    let body = r#"{"records":[],"table":"t","mode":"upsert","other":1}"#;
    let answer = json_request(
        &api,
        Method::POST,
        "/api/projects/a/data/records/save",
        body,
    )
    .await;
    assert_json(&answer, 200, &json!({ "success": true, "count": 2 }));
    assert_eq!(
        api.harness.calls.named("project.data.records.save")[4],
        json!({ "projectId": "a", "records": [], "table": "t", "mode": "upsert" })
    );

    api.harness
        .on("project.data.records.save", "no such table: t");
    let answer = json_request(
        &api,
        Method::POST,
        "/api/projects/a/data/records/save",
        r#"{"records":[]}"#,
    )
    .await;
    assert_error(&answer, 400, "no such table: t");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_analysis_is_the_harnesss_answer() {
    let api = TestApi::start().await;
    let analysis = json!({ "summary": "A small app", "tables": [] });
    api.harness.on("project.analyze", analysis.clone());
    let answer = api.get("/api/projects/a/analyze").await;
    assert_json(&answer, 200, &analysis);
    assert_calls(
        &api.harness.calls,
        &[("project.analyze", json!({ "projectId": "a" }))],
    );

    api.harness.on("project.analyze", "project not found: a");
    let answer = api.get("/api/projects/a/analyze").await;
    assert_error(&answer, 500, "project not found: a");
    assert!(api.host.calls.is_empty());
}
