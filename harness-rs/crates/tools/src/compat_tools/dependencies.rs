//! A registry request is evidence for a separate authorization decision.
//! No tool argument or output string constitutes a grant.
use super::*;
use worldbase_exec::sandbox::{LocalDependency, Profile, Registry};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    registry: Option<Registry>,
    local: Vec<LocalDependency>,
    root: PathBuf,
    cwd: PathBuf,
    command: String,
}

pub fn requested(args: &Value) -> bool {
    args.get("dependency_registry").is_some() || args.get("dependency_paths").is_some()
}

impl Grant {
    pub fn resolve(args: &Value, root: &Path, cwd: &Path) -> Option<Self> {
        if !matches!(args.get("local_access"), None | Some(Value::Bool(false)))
            || args.as_object()?.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "command"
                        | "cwd"
                        | "project_id"
                        | "project"
                        | "timeout"
                        | "timeout_seconds"
                        | "local_access"
                        | "dependency_registry"
                        | "dependency_paths"
                )
            })
        {
            return None;
        }
        let root = worldbase_exec::sandbox::validate_root(root).ok()?;
        let cwd = cwd.canonicalize().ok()?;
        if !cwd.starts_with(&root) || !cwd.is_dir() || worldbase_exec::sandbox::sensitive_path(&cwd)
        {
            return None;
        }
        let command = args["command"].as_str()?;
        validate_shell_command(command).ok()?;
        let (registry, local) = match (
            args.get("dependency_registry"),
            args.get("dependency_paths"),
        ) {
            (Some(id), None) => (Some(Registry::parse(id.as_str()?)?), vec![]),
            (None, Some(paths)) => {
                let paths = paths.as_array()?;
                if !(1..=8).contains(&paths.len()) {
                    return None;
                }
                let local = paths
                    .iter()
                    .map(|v| LocalDependency::resolve(Path::new(v.as_str()?), &root))
                    .collect::<Option<Vec<_>>>()?;
                if local.len() > 1 && local.iter().any(LocalDependency::is_socket) {
                    return None;
                }
                (None, local)
            }
            _ => return None,
        };
        Some(Self {
            registry,
            local,
            root,
            cwd,
            command: command.to_owned(),
        })
    }

    pub fn summary(&self) -> String {
        let access = if let Some(registry) = self.registry {
            format!(
                "本次命令及其子进程可连接依赖源 HTTPS 443，允许的域名为 {}",
                registry.hosts().join(", ")
            )
        } else if self.local[0].is_socket() {
            format!(
                "本次命令可读写本地测试数据库，请确认目标是测试实例 {:?}",
                self.local[0].path()
            )
        } else {
            format!(
                "本次命令可只读访问额外的依赖目录 {:?}",
                self.local
                    .iter()
                    .map(LocalDependency::path)
                    .collect::<Vec<_>>()
            )
        };
        format!(
            "{access}\nworkspace={:?}\ncwd={:?}\ncommand={:?}",
            self.root, self.cwd, self.command
        )
    }

    pub(super) fn profile(&self, input: &Value, root: &Path, cwd: &Path) -> Result<Profile> {
        anyhow::ensure!(
            Self::resolve(input, root, cwd).as_ref() == Some(self),
            "dependency access target changed"
        );
        Ok(self
            .registry
            .map(Profile::Dependencies)
            .unwrap_or(Profile::Workspace))
    }

    pub(super) fn paths(&self) -> &[LocalDependency] {
        &self.local
    }
}

pub(super) fn add_properties(schema: &mut Value) {
    schema["properties"]["dependency_registry"] = json!({
        "type":"string",
        "enum": Registry::ALL.map(Registry::id),
        "description": "Request separate one-call HTTPS access to one package registry family for a necessary dependency fetch. Omit for offline work. Use only for the missing dependency step or a safe standalone check, never to replay unrelated work. A refusal is final."
    });
    schema["properties"]["dependency_paths"] = json!({
        "type":"array", "items":{"type":"string"}, "minItems":1, "maxItems":8,
        "description": "Request one-call read-only access to exact absolute local dependency or SDK directories for ANY toolchain if the automatic local view is insufficient. On macOS a single known test database socket is also supported. Verify it is a test instance before requesting it. Do not combine with dependency_registry or select a home, settings or credentials directory."
    });
}

fn failure_registry(text: &str) -> Option<Registry> {
    let text = text.to_ascii_lowercase();
    if text.contains("/cache/download/") && text.contains("no such file or directory")
        || text.contains("module lookup disabled by goproxy=off")
    {
        return Some(Registry::Go);
    }
    if text.contains("enotcached") && text.contains("registry.npmjs.org") {
        return Some(Registry::Npm);
    }
    if text.contains("offline")
        && (text.contains("crates.io index") || text.contains("failed to download"))
    {
        return Some(Registry::Cargo);
    }
    if text.contains("could not find package")
        && text.contains("in cache")
        && text.contains("--offline")
    {
        return Some(Registry::Dart);
    }
    if text.contains("err_pnpm_no_offline") || text.contains("err_pnpm_no_meta") {
        return Some(Registry::Npm);
    }
    let network_error = [
        "could not resolve host",
        "failed to lookup address",
        "name or service not known",
        "could not resolve hostname",
        "temporary failure in name resolution",
        "no such host",
        "network is unreachable",
        "network access is disabled",
        "operation not permitted",
        "nodename nor servname provided",
        "enotfound",
        "eai_again",
        "failed to establish a new connection",
        "network is disabled",
        "unable to access the network",
        "unknownhostexception",
        "eperm",
    ]
    .iter()
    .any(|s| text.contains(s));
    if !network_error {
        return None;
    }
    Registry::ALL.into_iter().find(|r| {
        r.hosts()
            .iter()
            .any(|host| *host != "storage.googleapis.com" && text.contains(host))
    })
}

pub(crate) fn annotate(record: &mut Value) {
    if (record["status"] != "failed" && record["passed"] != false)
        || record["timedOut"] == true
        || record["cancelled"] == true
        || record["exitCode"].as_i64().is_none_or(|v| v <= 0)
        || record.get("dependencyRegistry").is_some()
        || record["nativeExecution"] == true
    {
        return;
    }
    let fields = ["stderr", "stderrTail", "stdout", "stdoutTail"];
    let mut access_error = false;
    for field in fields {
        let Some(output) = record[field].as_str() else {
            continue;
        };
        for line in output.lines() {
            let lower = line.to_ascii_lowercase();
            if ![
                "operation not permitted",
                "eperm",
                "permission denied",
                "eacces",
                "access is denied",
                "read-only file system",
                "erofs",
            ]
            .iter()
            .any(|message| lower.contains(message))
            {
                continue;
            }
            access_error = true;
            if lower.contains(".git/") || lower.contains(".git\\") {
                record["guidance"] = json!("Access to Git metadata failed. Dependency directory grants cannot enable Git writes. Check which steps completed. Only if the user requested this Git operation and it has not been refused, request local_access for the missing step. Never change terminals, remove locks or replay completed work to bypass an access restriction.");
                return;
            }
        }
    }
    let registry = fields
        .iter()
        .find_map(|field| record[*field].as_str().and_then(failure_registry));
    if let Some(registry) = registry {
        record["dependencyBlocked"] = json!(registry.id());
        record["guidance"] = json!(format!(
            "An offline dependency fetch failed. For a necessary public package, request dependency_registry=\"{}\" on the separate missing step in the same cwd. Inspect prior effects first. Do not repeat completed steps, probe mirrors or suppress tests. Respect offline constraints and refusals.",
            registry.id()
        ));
    } else if access_error {
        record["guidance"] = json!("Check the denied resource and previous effects. Use the command's private temporary directory for scratch files. A dependency directory grant only permits reading a specific SDK or package directory. Do not retry refused operations or switch terminals to bypass access controls.");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_revalidates_location_command_and_source() -> Result<()> {
        let project = tempfile::tempdir()?;
        let root = project.path().canonicalize()?;
        let sub = root.join("member");
        std::fs::create_dir(&sub)?;
        let args = json!({"command":"cargo fetch --locked","dependency_registry":"cargo"});
        let grant = Grant::resolve(&args, &root, &sub).unwrap();
        assert_eq!(
            grant.profile(&args, &root, &sub)?,
            Profile::Dependencies(Registry::Cargo)
        );
        assert!(grant.profile(&args, &root, &root).is_err());
        assert!(grant.profile(&args, &sub, &sub).is_err());
        for (key, value) in [("dependency_registry", "npm"), ("command", "cargo test")] {
            let mut changed = args.clone();
            changed[key] = json!(value);
            assert!(grant.profile(&changed, &root, &sub).is_err());
        }
        for invalid in [
            json!({"command":"cargo fetch","dependency_registry":"https://index.crates.io"}),
            json!({"command":"cargo fetch","dependency_registry":"cargo","dependency_paths":[sub]}),
            json!({"command":"cargo fetch","dependency_registry":"cargo","local_access":true}),
            json!({"command":"cargo fetch","dependency_registry":"cargo","env":{"HOME":sub}}),
            json!({"command":"cargo fetch","dependency_paths":[]}),
            json!({"command":"cargo fetch","dependency_paths":[root]}),
        ] {
            assert!(requested(&invalid));
            assert!(Grant::resolve(&invalid, &root, &sub).is_none());
        }
        Ok(())
    }

    #[test]
    fn access_errors_are_not_missing_dependencies() {
        for error in [
            "fatal: Unable to create '/repo/.git/index.lock': Operation not permitted",
            "fatal: could not write .git/objects: Read-only file system",
            r"fatal: cannot lock ref C:\repo\.git\refs\heads\main: Permission denied",
        ] {
            let mut result = json!({"status":"failed","exitCode":128,"stderr":error});
            annotate(&mut result);
            let hint = result["guidance"].as_str().unwrap();
            assert!(hint.contains("Git metadata") && hint.contains("local_access"));
            assert!(!hint.contains("dependency_paths"));
            assert_eq!(result["stderr"], error);
            assert_eq!(result["exitCode"], 128);
        }
        let mut result = json!({"status":"failed","exitCode":1,"stderr":"EPERM: /tmp/result"});
        annotate(&mut result);
        assert!(!result["guidance"]
            .as_str()
            .unwrap()
            .contains("dependency_paths"));
        for mut result in [
            json!({"status":"failed","exitCode":1,"stderr":"fatal: .git/index.lock: File exists"}),
            json!({"status":"failed","exitCode":1,"nativeExecution":true,"stderr":"EPERM: .git/index"}),
            json!({"status":"failed","exitCode":1,"nativeExecution":true,"stderr":"module lookup disabled by GOPROXY=off"}),
        ] {
            let before = result.clone();
            annotate(&mut result);
            assert_eq!(result, before);
        }
    }

    #[test]
    fn missing_package_guidance_preserves_the_actual_process_result() {
        let mut record = json!({"status":"failed","exitCode":101,
            "stderrTail":"location searched: crates.io index\nusing offline mode"});
        annotate(&mut record);
        assert_eq!(record["dependencyBlocked"], "cargo");
        assert_eq!(record["status"], "failed");
        assert_eq!(record["exitCode"], 101);
        assert!(!requested(&record));
        for mut result in [
            json!({"status":"completed","exitCode":0}),
            json!({"status":"failed","exitCode":0}),
            json!({"status":"failed","exitCode":1,"cancelled":true}),
            json!({"status":"failed","exitCode":1,"timedOut":true}),
            json!({"status":"failed","exitCode":1,"dependencyRegistry":"cargo"}),
        ] {
            result["stderr"] = record["stderrTail"].clone();
            let before = result.clone();
            annotate(&mut result);
            assert_eq!(result, before);
        }
        let mut check =
            json!({"passed":false,"exitCode":1,"stderr":"module lookup disabled by GOPROXY=off"});
        annotate(&mut check);
        assert_eq!(check["dependencyBlocked"], "go");
        assert_eq!(check["passed"], false);
    }
}
