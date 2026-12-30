//! The preview cannot connect to the LAN control plane. Keep the generated
//! project's data URL contract entirely inside the same sandbox instead.
use super::{managed_path, sandbox, Profile, ProjectRuntime};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::{fs, path::Path};
use tokio::process::Command;

const PRELOAD: &str = include_str!("preview_data.cjs");

pub(super) fn confine(command: &mut Command, root: &Path, port: u16) -> Result<sandbox::Guard> {
    let meta = managed_path(root, ".world-meta.json")?;
    let schema = fs::read(meta)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|mut meta| meta.get_mut("dataSchema").map(Value::take));
    let Some(schema) = schema.filter(|s| s["database"] == "sqlite") else {
        return sandbox::confine(command, root, Profile::Preview(port));
    };
    let db = managed_path(
        root,
        schema["dbPath"]
            .as_str()
            .context("SQLite dataSchema is missing dbPath")?,
    )?;
    anyhow::ensure!(db != root, "SQLite dataSchema is missing dbPath");
    let statements = ProjectRuntime::table_definitions(
        schema.as_object().context("invalid project dataSchema")?,
    )?;
    let project_id = root
        .file_name()
        .and_then(|id| id.to_str())
        .context("invalid project ID")?;
    sandbox::confine_node_preview(
        command,
        root,
        port,
        PRELOAD,
        &json!({
            "projectId": project_id,
            "baseUrl": super::project_data_base_url(project_id),
            "db": db,
            "schema": schema["tables"],
            "statements": statements,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{loopback_client, START_READY_TIMEOUT};

    #[tokio::test]
    async fn managed_preview_data_stays_in_the_project_and_matches_host_records() {
        if crate::bundled_node()
            .or_else(|| crate::which("node"))
            .is_none()
        {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let runtime = ProjectRuntime::new(directory.path().to_owned());
        let root = directory.path().join("test-project");
        let server = root.join(".next/standalone");
        fs::create_dir_all(&server).unwrap();
        let tables = json!([{
            "name":"items",
            "columns":[
                {"name":"id","type":"INTEGER","primaryKey":true},
                {"name":"title","type":"TEXT","notNull":true},
                {"name":"checked","type":"INTEGER","defaultValue":0}
            ]
        },{
            "name":"labels","columns":[{"name":"id","type":"TEXT","primaryKey":true}]
        },{
            "name":"composite","columns":[
                {"name":"id","type":"TEXT","primaryKey":true},
                {"name":"group_id","type":"TEXT","primaryKey":true}
            ]
        },{
            "name":"drift","columns":[{"name":"id","type":"TEXT","primaryKey":true}]
        },{
            "name":"other_key","columns":[{"name":"key","type":"TEXT","primaryKey":true}]
        }]);
        fs::write(
            root.join(".world-meta.json"),
            json!({
                "dataSchema": {"database":"sqlite","dbPath":"data/app.sqlite","tables":tables}
            })
            .to_string(),
        )
        .unwrap();
        // Exercise the production command and sandbox, including the standalone
        // cwd, URL/Request variants, and a separate host socket that must stay
        // unreachable. Never send traffic to the user's own LAN interface.
        let forbidden = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        fs::write(server.join("server.js"), r#"
            const http = require('node:http');
            const base = process.env.THE_WORLD_PROJECT_DATA_BASE_URL;
            http.createServer(async (req, res) => {
                try {
                    const parts = [];
                    for await (const chunk of req) parts.push(chunk);
                    const { route, body, probe } = JSON.parse(Buffer.concat(parts).toString());
                    const url = probe || base + route;
                    const result = body == null ? await fetch(new Request(url)) : await fetch(url, {
                        method: 'POST', body: JSON.stringify(body), headers: {'content-type':'application/json'}
                    });
                    res.writeHead(result.status);
                    res.end(await result.text());
                } catch (error) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ error: error.message, cause: error.cause?.code }));
                }
            }).listen(Number(process.env.PORT), process.env.HOSTNAME);
        "#).unwrap();
        let info = runtime.start_dev("test-project").await.unwrap();
        let client = loopback_client(START_READY_TIMEOUT).unwrap();
        let call = |route: &str, body: Value| {
            let req = client
                .post(&info.url)
                .json(&json!({"route":route, "body":body}));
            async move {
                let resp = req.send().await.unwrap();
                let status = resp.status().as_u16();
                let data = resp.json::<Value>().await.unwrap();
                (status, data)
            }
        };
        assert_eq!(
            call("/schema", Value::Null).await,
            (200, json!({"schema":tables}))
        );
        let first = json!({"id":1,"title":"first","checked":true});
        assert_eq!(
            call("/records/save", json!({"table":"items","record":first})).await,
            (
                200,
                json!({"table":"items","count":1,"mode":"upsert","success":true})
            )
        );
        let host_read = || {
            runtime
                .project_data_read_records_for_ui(
                    "test-project",
                    "items",
                    None,
                    None,
                    None,
                    Some("id"),
                    None,
                    None,
                )
                .unwrap()
        };
        assert_eq!(host_read(), json!([{"id":1,"title":"first","checked":1}]));
        runtime
            .project_data_save_records_for_ui(
                "test-project",
                "items",
                &json!([{"id":2,"title":"second"}]),
                Some("insert"),
            )
            .unwrap();
        assert_eq!(
            call("/records/query", json!({"table":"items","orderBy":"id"})).await,
            (200, json!({"rows":host_read()}))
        );
        let select = json!({
            "table":"items", "orderBy":"id", "orderDirection":"desc", "columns":["title"], "limit":1
        });
        assert_eq!(
            call("/records/query", select).await,
            (200, json!({"rows":[{"title":"second"}]}))
        );
        assert_eq!(
            call(
                "/records/save",
                json!({"table":"items","records":[{"id":1,"title":"updated"}]})
            )
            .await
            .0,
            200
        );
        assert_eq!(
            call(
                "/records/query",
                json!({"table":"items","filters":{"checked":true}})
            )
            .await,
            (
                200,
                json!({"rows":[{"id":1,"title":"updated","checked":1}]})
            )
        );
        let before = host_read();
        for body in [
            json!({"table":"items","records":[{"id":3,"title":"rollback"},first],"mode":"insert"}),
            json!({"table":"items","record":{"unknown":1}}),
            json!({"table":"sqlite_master","record":{"name":"forbidden"}}),
            json!({"table":"items","mode":"delete","record":first}),
        ] {
            assert_eq!(call("/records/save", body).await.0, 400);
            assert_eq!(before, host_read());
        }
        for body in [
            json!({"table":"items"}),
            json!({"id":1}),
            json!({"table":"items","id":null}),
            json!({"table":"items","id":false}),
            json!({"table":"items","id":1.5}),
            json!({"table":"items","id":9007199254740992_u64}),
            json!({"table":"items","id":" "}),
            json!({"table":"items","id":""}),
            json!({"table":"items","id":"1\u{0}"}),
            json!({"table":"items","id":[1,2]}),
            json!({"table":"items","id":1,"filters":{}}),
            json!({"table":"items","id":1,"projectId":"other"}),
            json!({"table":"items; DROP TABLE items","id":1}),
            json!({"table":"composite","id":"x"}),
            json!({"table":"other_key","id":"x"}),
        ] {
            assert_eq!(call("/records/delete", body.clone()).await.0, 400, "{body}");
        }
        for wrong in ["01", "1 OR 1=1", "1.0", "%"] {
            let (_, response) = call("/records/delete", json!({"table":"items","id":wrong})).await;
            assert_eq!(response["count"], 0);
        }
        assert_eq!(before, host_read());
        assert_eq!(
            call("/query", json!({"sql":"DELETE FROM items"})).await.0,
            400
        );
        assert_eq!(
            call("/query", json!({"sql":"SELECT COUNT(*) AS n FROM items"})).await,
            (200, json!({"rows":[{"n":2}]}))
        );
        assert_eq!(
            call("/tables", Value::Null).await,
            (
                200,
                runtime.project_data_tables_for_ui("test-project").unwrap()
            )
        );
        assert_eq!(
            call("/summary", Value::Null).await,
            (
                200,
                runtime.project_data_summary_for_ui("test-project").unwrap()
            )
        );
        let host = forbidden.local_addr().unwrap();
        let probe = client
            .post(&info.url)
            .json(
                &json!({ "probe":format!("http://{host}/api/projects/test-project/data/tables") }),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(probe.status().as_u16(), 500);
        let db = rusqlite::Connection::open(root.join("data/app.sqlite")).unwrap();
        db.execute_batch(
            "
            INSERT INTO labels VALUES ('A-1'),('a-1'),('guard');
            CREATE TRIGGER guard AFTER DELETE ON labels WHEN OLD.id='guard' BEGIN
              DELETE FROM items WHERE id=1;
            END;
            DROP TABLE drift;
            CREATE TABLE drift(id TEXT);
            INSERT INTO drift VALUES ('x'),('x');
        ",
        )
        .unwrap();
        for (table, id) in [("labels", "guard"), ("drift", "x")] {
            assert_eq!(
                call("/records/delete", json!({"table":table,"id":id}))
                    .await
                    .0,
                400
            );
        }
        assert_eq!(before, host_read());
        let remove = json!({"table":"labels","id":"A-1"});
        assert_eq!(
            call("/records/delete", remove.clone()).await,
            (
                200,
                json!({"success":true,"table":"labels","id":"A-1","count":1,"deleted":true})
            )
        );
        assert_eq!(call("/records/delete", remove).await.1["count"], 0);
        assert_eq!(
            call("/records/query", json!({"table":"labels","orderBy":"id"})).await,
            (200, json!({"rows":[{"id":"a-1"},{"id":"guard"}]}))
        );
        assert_eq!(
            call("/records/delete", json!({"table":"items","id":1}))
                .await
                .1["count"],
            1
        );
        assert!(runtime.stop_dev("test-project").await.unwrap());
        assert!(client.get(&info.url).send().await.is_err());
        assert_eq!(json!([before[1]]), host_read());
    }

    #[cfg(unix)]
    #[test]
    fn preview_rejects_database_aliases_and_parent_paths_before_launch() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("test-project");
        fs::create_dir(&root).unwrap();
        std::os::unix::fs::symlink(directory.path(), root.join("other")).unwrap();
        for path in ["../app.sqlite", "other/app.sqlite", "/app.sqlite", ".env"] {
            fs::write(
                root.join(".world-meta.json"),
                json!({
                    "dataSchema":{"database":"sqlite","dbPath":path}
                })
                .to_string(),
            )
            .unwrap();
            let mut cmd = Command::new("/bin/sh");
            cmd.current_dir(&root);
            assert!(confine(&mut cmd, &root, 12345).is_err(), "{path}");
        }
    }
}
