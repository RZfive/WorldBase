use anyhow::{ensure, Context, Result};
use regex::Regex;
use serde_json::{json, Value};
use std::{path::Path, sync::LazyLock};
use tokio::process::Command;

// Pass the approved command as data, never as PowerShell source or a script
// on disk. Only cmd.exe interprets it, with AutoRun disabled. ShellExecute
// owns consent and credentials. Its separate window cannot inherit our pipes.
const LAUNCHER: &str = r#"
$ErrorActionPreference = 'Stop'
try {
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = [Environment]::SystemDirectory + '\cmd.exe'
    $info.UseShellExecute = $true
    $info.Verb = 'runas'
    $info.WorkingDirectory = [Environment]::CurrentDirectory
    $info.Arguments = '/d /s /c ' + [char]34 + $env:WORLDBASE_ADMIN_COMMAND + [char]34
    $env:WORLDBASE_ADMIN_COMMAND = $null
    $child = [System.Diagnostics.Process]::Start($info)
    $child.WaitForExit()
    exit $child.ExitCode
} catch {
    $cause = $_.Exception.GetBaseException()
    if ($cause.NativeErrorCode -eq 1223) { exit 1223 }
    [Console]::Error.WriteLine($cause.Message)
    exit 1
}
"#;

fn launcher(command: &str, system_root: &Path) -> Result<Command> {
    ensure!(
        system_root.is_absolute(),
        "Missing Windows system directory"
    );
    // Reserve room for the cmd.exe path, flags and enclosing quotes.
    ensure!(
        command.encode_utf16().count() <= 8100 && !command.contains(['\0', '\r', '\n']),
        "Use a single Windows administrator command of at most 8100 characters"
    );
    let mut process =
        Command::new(system_root.join("System32/WindowsPowerShell/v1.0/powershell.exe"));
    process
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            LAUNCHER,
        ])
        .env("WORLDBASE_ADMIN_COMMAND", command);
    Ok(process)
}

pub(super) fn command(command: &str) -> Result<Command> {
    ensure!(cfg!(windows), "run_as_admin requires Windows");
    let system_root =
        std::env::var_os("SystemRoot").context("Windows SystemRoot is unavailable")?;
    launcher(command, Path::new(&system_root))
}

/// Only classify failed, finished commands. An installation failure (1603)
/// or ordinary file access denial alone does not establish a need for UAC.
pub(super) fn annotate_failure(record: &mut Value, requested: bool) {
    let code = record["exitCode"].as_i64();
    let msi = record["command"]
        .as_str()
        .is_some_and(|s| s.to_ascii_lowercase().contains("msiexec"));
    let has_output = |pattern: &Regex| {
        ["stderr", "stdout", "stderrTail", "stdoutTail", "error"]
            .iter()
            .any(|key| record[*key].as_str().is_some_and(|s| pattern.is_match(s)))
    };
    static CANCELLED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\boperation was cancel(?:l)?ed by the user\b|操作已被用户取消|用户取消了操作",
        )
        .expect("Windows cancellation error pattern")
    });
    if code == Some(1223) || has_output(&CANCELLED) || (code == Some(1602) && msi) {
        record["reason"] = json!("windows_user_cancelled");
        record["error"] = json!("The user cancelled the Windows operation. Stop. Do not retry, ask again or use a different tool.");
        return;
    }
    if requested {
        return;
    }
    static REQUIRED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)\berror_elevation_required\b|\brequires elevation\b|",
            r"\byou must be an administrator\b|\brequires? (?:an? )?(?:elevated|administrator) (?:privileges?|permissions?|command prompt)\b|",
            r"\b(?:error|错误)\s*[:：]?\s*1730\b|请求的操作需要提升|需要管理员权限|必须是管理员",
        )).expect("Windows elevation error pattern")
    });
    if code == Some(740) || has_output(&REQUIRED) {
        record["reason"] = json!("windows_elevation_required");
        record["message"] = json!("Windows requires administrator privileges. Request user approval with run_shell_command(run_as_admin=true) for just the failed operation. Do not repeat unelevated, bypass UAC, or replay a batch.");
    } else if code == Some(1603) && msi {
        record["message"] = json!("MSI 1603 is a general installation failure. Check the installer log before retrying. If it reports error 1730, request user approval with run_as_admin=true for the affected operation.");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launcher_keeps_unicode_and_metacharacters_out_of_the_script() {
        let root = tempfile::tempdir().unwrap();
        let text = r#""C:\程序\例子.exe" "a & b" '$(foo)'"#;
        let launcher = launcher(text, root.path()).unwrap();
        let command = launcher.as_std();
        assert!(Path::new(command.get_program()).is_absolute());
        assert_eq!(command.get_args().last().unwrap(), LAUNCHER);
        assert!(command
            .get_args()
            .all(|arg| !arg.to_string_lossy().contains(text)));
        assert!(command
            .get_envs()
            .any(|(key, value)| key == "WORLDBASE_ADMIN_COMMAND" && value.unwrap() == text));
    }

    #[test]
    fn detects_specific_failures_without_promoting_generic_errors_or_cancellation() {
        for (code, message, requested, reason) in [
            (740, "", false, "windows_elevation_required"),
            (
                1603,
                "Error 1730. You must be an Administrator",
                false,
                "windows_elevation_required",
            ),
            (
                1,
                "请求的操作需要提升。",
                false,
                "windows_elevation_required",
            ),
            (1603, "Fatal error during installation", false, "completed"),
            (5, "Access is denied", false, "completed"),
            (740, "", true, "completed"),
            (1223, "Requires elevation", true, "windows_user_cancelled"),
            (
                1,
                "The operation was canceled by the user",
                false,
                "windows_user_cancelled",
            ),
            (1602, "", false, "windows_user_cancelled"),
        ] {
            let mut record = json!({"command":"msiexec /x app.msi", "exitCode":code, "stderrTail":message, "reason":"completed"});
            annotate_failure(&mut record, requested);
            assert_eq!(record["reason"], reason, "{code} {message}");
        }
    }
}
