//! Extract the innermost project frame for each unittest failure. Absolute
//! path frames from installed dependencies and the Python runtime are skipped.
use super::{python, strip_ansi, Diagnostic};
use std::path::Component;

pub(super) fn diagnostics(stderr: &str) -> Vec<Diagnostic> {
    let mut locations = python::TestLocations::default();
    let (mut report, mut traceback) = (false, false);
    let mut frame = None;
    for raw in stderr.lines() {
        let clean = strip_ansi(raw);
        let text = clean.trim_end();
        if text.starts_with("ERROR: ") || text.starts_with("FAIL: ") {
            report = true;
            traceback = false;
            frame = None;
            continue;
        }
        if report && text == "Traceback (most recent call last):" {
            traceback = true;
            frame = None;
            continue;
        }
        if !traceback {
            continue;
        }
        if text.starts_with("  File \"") {
            if let Some(mut site) = python::parse_traceback_file(text, text) {
                if let Some(path) = &site.file {
                    if path.as_os_str().len() <= 240
                        && !path.starts_with(".venv")
                        && path.components().all(|p| matches!(p, Component::Normal(_)))
                        && !path.to_string_lossy().contains([':', '\0'])
                        && !path.to_string_lossy().split(['/', '\\']).any(|p| {
                            matches!(p, "" | "." | "..") || p.chars().any(char::is_control)
                        })
                        && site.line.is_some_and(|n| n > 0)
                    {
                        site.raw = None;
                        frame = Some(site);
                    }
                }
            }
        } else if !text.is_empty() && !text.starts_with(char::is_whitespace) {
            if let Some(message) = python::parse_traceback_exception(text) {
                traceback = false;
                if let Some(mut diagnostic) = frame.take() {
                    diagnostic.message = message.chars().take(96).collect();
                    diagnostic.confidence = 0.95;
                    if !locations.push(diagnostic) {
                        break;
                    }
                }
            }
        }
    }
    locations.entries
}
