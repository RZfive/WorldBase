//! Source and state live in the same database. Editing a bundle replaces its
//! source atomically, never its state. Legacy single-page apps stay readable.
use super::{now_ts, Store};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, OptionalExtension, Row};
use serde_json::Value;
use worldbase_protocol::types::LightApp;

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn read_row(row: &Row<'_>) -> rusqlite::Result<LightApp> {
    let mut app = match row.get::<_, Option<String>>(3)? {
        Some(json) => serde_json::from_str(&json).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                3,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?,
        None => LightApp {
            format: "html".into(),
            version: "legacy".into(),
            updated_at: row.get(2)?,
            surfaces: vec!["launchpad".into()],
            ..Default::default()
        },
    };
    app.id = row.get(0)?;
    app.name = row.get(1)?;
    app.created_at = row.get(2)?;
    app.enabled = row.get(4)?;
    Ok(app)
}

impl Store {
    pub fn add_lightapp(&self, id: &str, name: &str) -> Result<()> {
        ensure!(valid_id(id), "invalid light app id");
        self.conn.lock().unwrap().execute(
            "INSERT INTO lightapps (id,name,created_at) VALUES (?1,?2,?3)",
            params![id, name, now_ts()],
        )?;
        Ok(())
    }

    pub fn list_lightapps(&self) -> Result<Vec<LightApp>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT l.id,l.name,l.created_at,b.metadata,COALESCE(a.enabled,1)
             FROM lightapps l LEFT JOIN lightapp_bundles b ON l.id=b.id
             LEFT JOIN applications a ON a.app_id='worldbase.lightapp.' || l.id
             ORDER BY COALESCE(json_extract(b.metadata,'$.updatedAt'),l.created_at) DESC,l.rowid DESC"
        )?;
        let rows = stmt.query_map([], read_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn get_lightapp(&self, id: &str) -> Result<LightApp> {
        ensure!(valid_id(id), "invalid light app id");
        let mut app = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT l.id,l.name,l.created_at,b.source,COALESCE(a.enabled,1)
             FROM lightapps l LEFT JOIN lightapp_bundles b ON l.id=b.id
             LEFT JOIN applications a ON a.app_id='worldbase.lightapp.' || l.id WHERE l.id=?1",
                [id],
                read_row,
            )
            .optional()?
            .context("unknown light app")?;
        if app.version == "legacy" {
            let dir = Self::default_dir().join("lightweight-apps").join(id);
            let path = dir.join("index.html");
            ensure!(
                !dir.is_symlink() && !path.is_symlink(),
                "invalid legacy source"
            );
            app.html = Some(std::fs::read_to_string(path)?);
        }
        Ok(app)
    }

    /// An ID always denotes an edit. Only the host can assign new identities.
    pub fn save_lightapp(&self, mut app: LightApp) -> Result<LightApp> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        app.updated_at = now_ts();
        app.enabled = true;
        if app.id.is_empty() {
            app.id = uuid::Uuid::new_v4().simple().to_string()[..18].to_owned();
            app.created_at = app.updated_at.clone();
            tx.execute(
                "INSERT INTO lightapps (id,name,created_at) VALUES (?1,?2,?3)",
                params![app.id, app.name, app.created_at],
            )?;
        } else {
            ensure!(valid_id(&app.id), "invalid light app id");
            let (created, enabled, version): (String, bool, String) = tx
                .query_row(
                    "SELECT l.created_at,COALESCE(a.enabled,1),COALESCE(b.version,'legacy')
                 FROM lightapps l LEFT JOIN lightapp_bundles b ON l.id=b.id
                 LEFT JOIN applications a ON a.app_id='worldbase.lightapp.' || l.id WHERE l.id=?1",
                    [&app.id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?
                .context("unknown light app")?;
            ensure!(
                app.version.is_empty() || app.version == version,
                "light app changed, reload before editing"
            );
            app.created_at = created;
            app.enabled = enabled;
            tx.execute(
                "UPDATE lightapps SET name=?1 WHERE id=?2",
                params![app.name, app.id],
            )?;
        }
        app.version = uuid::Uuid::new_v4().simple().to_string();
        let source = serde_json::to_string(&app)?;
        let metadata = app.metadata();
        tx.execute(
            "INSERT INTO lightapp_bundles (id,version,metadata,source) VALUES (?1,?2,?3,?4)
             ON CONFLICT(id) DO UPDATE SET version=excluded.version,metadata=excluded.metadata,
             source=excluded.source,revision=lightapp_bundles.revision+1",
            params![
                metadata.id,
                metadata.version,
                serde_json::to_string(&metadata)?,
                source
            ],
        )?;
        tx.commit()?;
        Ok(metadata)
    }

    pub fn lightapp_state(&self, id: &str, version: &str) -> Result<(Value, i64)> {
        let (state, revision): (String, i64) = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT b.state,b.revision FROM lightapp_bundles b
             LEFT JOIN applications a ON a.app_id='worldbase.lightapp.' || b.id
             WHERE b.id=?1 AND b.version=?2 AND COALESCE(a.enabled,1)=1",
                params![id, version],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .context("light app changed, disabled or deleted")?;
        Ok((serde_json::from_str(&state)?, revision))
    }

    /// Never retain the database lock while executing untrusted code. A stale
    /// invocation cannot commit over a newer version or a concurrent write.
    pub fn commit_lightapp_state(
        &self,
        id: &str,
        version: &str,
        revision: i64,
        state: &Value,
    ) -> Result<()> {
        ensure!(state.is_object(), "light app state must be an object");
        let json = serde_json::to_string(state)?;
        ensure!(
            json.len() <= 2 * 1024 * 1024,
            "light app state exceeds 2 MiB"
        );
        let n = self.conn.lock().unwrap().execute(
            "UPDATE lightapp_bundles SET state=?4,revision=revision+1
             WHERE id=?1 AND version=?2 AND revision=?3 AND NOT EXISTS
             (SELECT 1 FROM applications WHERE app_id='worldbase.lightapp.' || ?1 AND enabled=0)",
            params![id, version, revision, json],
        )?;
        ensure!(n == 1, "light app state changed, disabled or deleted");
        Ok(())
    }

    pub fn delete_lightapp(&self, id: &str) -> Result<bool> {
        ensure!(valid_id(id), "invalid light app id");
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM lightapp_bundles WHERE id=?1", [id])?;
        let deleted = tx.execute("DELETE FROM lightapps WHERE id=?1", [id])? > 0;
        tx.commit()?;
        if deleted {
            let dir = Self::default_dir().join("lightweight-apps").join(id);
            if !dir.is_symlink() {
                let _ = std::fs::remove_file(dir.join("index.html"));
                let _ = std::fs::remove_dir(dir);
            }
        }
        Ok(deleted)
    }
}
