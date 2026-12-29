use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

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
        record["message"] = json!("Windows requires administrator privileges. Ask the user to perform the specific privileged operation separately. Do not repeat unelevated, bypass UAC, or replay a batch.");
    } else if code == Some(1603) && msi {
        record["message"] = json!("MSI 1603 is a general installation failure. Check the installer log before retrying. If it reports error 1730, stop and report the specific operation to the user.");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
