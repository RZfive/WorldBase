//! Locations in pytest's standard and short tracebacks. Prefer the final
//! exception frame over the caller, ignoring test output and captured logs.
use super::{strip_ansi, Diagnostic, DiagnosticSeverity};
use regex::Regex;
use std::{path::PathBuf, sync::OnceLock};

fn site(line: &str) -> Option<(PathBuf, u32, &str)> {
    static FOOTER: OnceLock<Regex> = OnceLock::new();
    let pattern = FOOTER.get_or_init(|| {
        Regex::new(r"^([^:\r\n]+\.pyi?):([1-9][0-9]*): (in .+|[A-Za-z_][\w.]*)$")
            .expect("pytest exception location")
    });
    let m = pattern.captures(line)?;
    let path = m.get(1)?.as_str();
    if path.len() > 240
        || m[3].len() > 160
        || path.trim() != path
        || path.chars().any(char::is_control)
        || path
            .split(['/', '\\'])
            .any(|s| matches!(s, "" | "." | ".."))
    {
        return None;
    }
    Some((PathBuf::from(path), m[2].parse().ok()?, m.get(3)?.as_str()))
}

#[derive(Default)]
struct Failure {
    frame: Option<(PathBuf, u32)>,
    message: String,
    complete: bool,
}

impl Failure {
    fn line(&mut self, text: &str) {
        if self.complete {
            return;
        }
        if let Some(message) = text.strip_prefix("E ") {
            if self.message.is_empty() {
                self.message.extend(message.trim().chars().take(96));
            }
        } else if text.contains(".py") {
            if self.message.is_empty() && text.contains(": in ") {
                // Short traceback: take the last frame before the exception.
                // A final external frame must clear a previous project frame.
                self.frame = site(text).map(|(file, line, _)| (file, line));
            } else if !self.message.is_empty() {
                if let Some((file, line, kind)) = site(text) {
                    if !kind.starts_with("in ") {
                        self.frame = Some((file, line));
                        self.complete = true;
                        if !self.message.starts_with(kind) {
                            self.message = format!("{kind}: {}", self.message);
                        }
                    }
                }
            }
        }
    }

    fn diagnostic(self) -> Option<Diagnostic> {
        let (file, line) = self.frame?;
        if self.message.is_empty() {
            return None;
        }
        Some(Diagnostic {
            severity: DiagnosticSeverity::Error,
            message: self.message,
            code: Some("PYTEST".into()),
            file: Some(file),
            line: Some(line),
            column: None,
            confidence: 0.95,
            raw: None,
        })
    }
}

// Keep distinct locations within the receipt budget. The generic parser
// can handle the rest if no supported traceback was found.
pub(super) fn diagnostics(stdout: &str) -> Vec<Diagnostic> {
    let mut locations = super::python::TestLocations::default();
    let mut section = false;
    let mut failure: Option<Failure> = None;
    for raw in stdout.lines().chain(["===="]) {
        let clean = strip_ansi(raw);
        let text = clean.trim_end();
        let heading = text.starts_with('=') && text.ends_with('=');
        let label =
            section && text.starts_with('_') && text.ends_with('_') && !text.starts_with("_ _ ");
        let captured = section && text.starts_with('-') && text.contains("Captured ");
        if !heading && !label && !captured {
            if let Some(test) = &mut failure {
                test.line(text);
            }
            continue;
        }
        let last = failure.take();
        if heading {
            section = matches!(text.trim_matches('=').trim(), "FAILURES" | "ERRORS");
        } else if label {
            failure = Some(Failure::default());
        }
        let Some(diagnostic) = last.and_then(Failure::diagnostic) else {
            continue;
        };
        if !locations.push(diagnostic) {
            break;
        }
    }
    locations.entries
}
