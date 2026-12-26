//! Track verification by selected folder, not by command count. A success in
//! one folder can never vouch for another. No additional commands are started.
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};
use worldbase_coding::{verification::documentation_only, verification_evidence_from_value};
use worldbase_tools::FolderWorkspace;

#[derive(Default)]
pub(super) struct Coverage {
    folders: Option<FolderWorkspace>,
    pending: BTreeSet<PathBuf>,
}

impl Coverage {
    pub(super) fn new(folders: Option<&FolderWorkspace>) -> Self {
        Self {
            folders: folders.filter(|f| !f.additional.is_empty()).cloned(),
            pending: BTreeSet::new(),
        }
    }

    pub(super) fn missing(&self) -> usize {
        self.pending.len()
    }

    pub(super) fn edit(&mut self, name: &str, input: &Value, files: &[PathBuf]) {
        let Some(folders) = &self.folders else {
            return;
        };
        if name.ends_with("_project_file")
            || matches!(
                name,
                "create_project" | "install_dependencies" | "finalize_project"
            )
            || ["project_id", "project"]
                .iter()
                .any(|key| input[*key].as_str().is_some_and(|s| !s.trim().is_empty()))
        {
            return;
        }
        for file in files {
            if let Ok((root, path)) = folders.resolve(file) {
                let full = path.canonicalize().unwrap_or(path);
                if !full.strip_prefix(root).is_ok_and(documentation_only) {
                    self.pending.insert(root.to_owned());
                }
            }
        }
    }

    pub(super) fn command(&mut self, receipt: &str) {
        // The native shell records the selected root at launch. A working
        // directory or an argument in model text cannot establish scope.
        if let Ok(value) = serde_json::from_str::<Value>(receipt) {
            if let Some(root) = value["workspace_root"].as_str() {
                self.pending.remove(Path::new(root));
            }
        }
    }

    pub(super) fn managed(&mut self, report: &Value) {
        if self.pending.is_empty() {
            return;
        }
        let Some(verified) = verified_roots(report) else {
            return;
        };
        self.pending
            .retain(|root| !verified.contains(root.as_path()));
    }
}

// Multi-folder receipts keep the profiles nested and the outcomes flat.
// Reassemble the per-folder evidence before trusting any of the successes.
// A docs-only result has no command outcomes and certifies no source changes.
fn verified_roots(report: &Value) -> Option<BTreeSet<&Path>> {
    if !report["passed"].is_boolean() || report["cancelled"] == true || report["timedOut"] == true {
        return None;
    }
    let outcomes = report["outcomes"].as_array()?;
    let mut verified = BTreeSet::new();
    if let Some(workspaces) = report.get("workspaces") {
        let mut by_root = BTreeMap::<&Path, Vec<Value>>::new();
        for result in outcomes {
            let root = Path::new(result["workspaceRoot"].as_str()?);
            by_root.entry(root).or_default().push(result.clone());
        }
        let mut seen = BTreeSet::new();
        for workspace in workspaces.as_array()? {
            let root = Path::new(workspace["workspaceRoot"].as_str()?);
            if !seen.insert(root) {
                return None;
            }
            let mut local = workspace.clone();
            let entries = by_root.remove(root).unwrap_or_default();
            local["outcomes"] = Value::Array(entries);
            let evidence = verification_evidence_from_value(&local).ok()?;
            if !evidence.passed && report["passed"] == false {
                // Keep this root open, but allow a sibling's completed
                // checks to stand until the next mutation there.
                continue;
            }
            if !evidence.succeeded() {
                return None;
            }
            if !evidence.outcomes.is_empty() {
                verified.insert(root);
            }
        }
        if !by_root.is_empty() {
            return None;
        }
    } else if !outcomes.is_empty() && verification_evidence_from_value(report).ok()?.succeeded() {
        let root = report["workspaceRoot"].as_str()?;
        if outcomes
            .iter()
            .any(|v| v.get("workspaceRoot").is_some_and(|value| value != root))
        {
            return None;
        }
        verified.insert(Path::new(root));
    }
    Some(verified)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn report(a: &Path, b: &Path) -> Value {
        let plan = |root: &Path| {
            json!({
                "workspaceRoot":root, "passed":true,
                "profile":{"projectKind":"frontendNode","commands":[
                    {"kind":"test","program":"npm","args":["test"],"required":true}
                ]},
                "outcomes":[]
            })
        };
        let out = |root: &Path| json!({"workspaceRoot":root,"kind":"test","program":"npm","args":["test"],"exitCode":0});
        json!({"passed":true, "workspaces":[plan(a),plan(b)],"outcomes":[out(b),out(a)]})
    }

    #[test]
    fn local_success_requires_its_own_commands_with_intact_identity() {
        let a = Path::new("A");
        let b = Path::new("B");
        let all = report(a, b);
        assert_eq!(verified_roots(&all), Some(BTreeSet::from([a, b])));
        for (field, value) in [
            ("workspaceRoot", json!("A")),
            ("exitCode", json!(1)),
            ("workspaceRoot", json!("elsewhere")),
            ("timedOut", json!(true)),
            ("args", json!(["install"])),
            ("kind", json!("lint")),
            ("cancelled", json!(true)),
        ] {
            let mut altered = all.clone();
            altered["outcomes"][0][field] = value;
            assert!(verified_roots(&altered).is_none(), "{field}");
        }
        let mut duplicate = all.clone();
        duplicate["workspaces"][0]["workspaceRoot"] = json!("B");
        assert!(verified_roots(&duplicate).is_none());
        let mut partial = all.clone();
        partial["passed"] = json!(false);
        partial["workspaces"][1]["passed"] = json!(false);
        partial["outcomes"][0]["exitCode"] = json!(1);
        assert_eq!(verified_roots(&partial), Some(BTreeSet::from([a])));
        partial["workspaces"][1]["passed"] = json!(true);
        assert!(verified_roots(&partial).is_none());
        let mut docs = all;
        docs["workspaces"][1]["profile"]["commands"] = json!([]);
        docs["outcomes"].as_array_mut().unwrap().remove(0);
        assert_eq!(verified_roots(&docs), Some(BTreeSet::from([a])));
    }

    #[test]
    fn scope_reopens_only_edited_repositories_and_binds_manual_receipts() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let nested = base.join("web");
        std::fs::create_dir_all(&nested).unwrap();
        let folders = FolderWorkspace {
            primary: base.clone(),
            additional: vec![nested.clone()],
        };
        let mut coverage = Coverage::new(Some(&folders));
        let save = "write_workspace_file";
        coverage.edit(
            save,
            &json!({}),
            &["README.md".into(), nested.join("logo.svg")],
        );
        coverage.edit(
            "write_project_file",
            &json!({"project_id":"p"}),
            &["app.js".into()],
        );
        assert_eq!(coverage.missing(), 0);
        coverage.edit(save, &json!({}), &["a.py".into(), nested.join("a.py")]);
        assert_eq!(coverage.missing(), 2);
        coverage.managed(&report(&base, &nested));
        assert_eq!(coverage.missing(), 0);
        coverage.edit(save, &json!({}), &[nested.join("a.py")]);
        coverage.command(&json!({"workspace_root":base,"cwd":nested}).to_string());
        coverage.command(&json!({"workspace_root":null,"cwd":nested}).to_string());
        assert_eq!(coverage.missing(), 1);
        coverage.command(&json!({"workspace_root":nested}).to_string());
        assert_eq!(coverage.missing(), 0);
    }
}
