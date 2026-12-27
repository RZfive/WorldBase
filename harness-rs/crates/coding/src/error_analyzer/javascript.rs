//! Recognize V8/Node exceptions without treating every stack frame as a
//! separate JVM error. Locations come from the log only, never the filesystem.
pub(super) mod tap;
use super::{strip_ansi, Diagnostic, DiagnosticSeverity};
use regex::Regex;
use std::{path::PathBuf, str::Lines, sync::LazyLock};

#[derive(Default)]
pub(super) struct Parser {
    excerpt: Option<(usize, Location)>,
}

struct Location {
    file: PathBuf,
    line: u32,
    column: Option<u32>,
}

fn location(text: &str) -> Option<Location> {
    static SOURCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(.+\.(?:[cm]?[jt]sx?|vue|svelte)):(\d+)(?::(\d+))?$").unwrap()
    });
    if text.len() > 4096 || !text.contains(':') {
        return None;
    }
    let path = text.strip_prefix("file://").unwrap_or(text);
    if path.contains("://") || path.starts_with("node:") {
        return None;
    }
    let parts = SOURCE.captures(path)?;
    let positive = |s: &str| s.parse::<u32>().ok().filter(|n| *n > 0);
    Some(Location {
        file: PathBuf::from(&parts[1]),
        line: positive(&parts[2])?,
        column: match parts.get(3) {
            Some(m) => Some(positive(m.as_str())?),
            None => None,
        },
    })
}

enum Frame {
    Internal,
    Source(Location),
    Invalid,
}

fn frame(line: &str) -> Option<Frame> {
    let body = line.strip_prefix("at ")?;
    let body = body
        .strip_prefix("async ")
        .unwrap_or(body)
        .trim_end_matches(" {");
    // Split at the opening delimiter after the function name. Paths
    // themselves can contain parentheses, spaces or Windows drive letters.
    let path = body
        .strip_suffix(')')
        .and_then(|s| s.split_once(" ("))
        .map_or(body, |(_, file)| file);
    if path.starts_with("node:")
        || path.starts_with("internal/")
        || path.starts_with("[eval]:")
        || path.starts_with("[stdin]:")
        || path == "<anonymous>"
    {
        return Some(Frame::Internal);
    }
    if let Some(pos) = location(path) {
        return Some(Frame::Source(pos));
    }
    // A malformed V8 source coordinate must not fall through to the JVM
    // stack parser (which also recognizes "at name(location)").
    let (file, _) = path.rsplit_once(':')?;
    let file = file
        .rsplit_once(':')
        .filter(|(_, n)| n.bytes().all(|b| b.is_ascii_digit()))
        .map_or(file, |(p, _)| p);
    matches!(
        file.rsplit_once('.')?.1,
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "mts" | "cts" | "tsx" | "vue" | "svelte"
    )
    .then_some(Frame::Invalid)
}

fn dependency(file: &std::path::Path) -> bool {
    file.to_string_lossy()
        .split(['/', '\\'])
        .any(|part| part == "node_modules")
}

impl Parser {
    pub(super) fn parse(
        &mut self,
        text: &str,
        raw: &str,
        tail: Lines<'_>,
    ) -> (Option<Diagnostic>, bool) {
        static ERROR: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^(?:[A-Za-z_$][\w$]*)?Error(?: \[ERR_[A-Z0-9_]+\])?:(?:\s|$)").unwrap()
        });
        if let Some((age, _)) = &mut self.excerpt {
            *age += 1;
            if *age > 3 {
                self.excerpt = None;
            }
        }
        if frame(text).is_some() {
            self.excerpt = None;
            return (None, true);
        }
        if !ERROR.is_match(text) {
            if let Some(pos) = location(text) {
                self.excerpt = Some((0, pos));
            }
            return (None, false);
        }

        // Syntax errors frequently show a file and a short code excerpt
        // above the error, followed only by internal frames.
        let mut best = self
            .excerpt
            .take()
            .filter(|_| text.starts_with("SyntaxError:"))
            .map(|(_, pos)| pos);
        let mut diff = text.starts_with("AssertionError [ERR_ASSERTION]:");
        let mut identified = best.is_some() || diff;
        let mut excerpt = String::new();
        for next in tail.take(20) {
            if next.len() > 4096 {
                break;
            }
            let clean = strip_ansi(next);
            let line = clean.trim();
            if line.is_empty() {
                continue;
            }
            // Node's strict assertions place a short comparison or a
            // +/- diff before the first frame. Preserve the comparison,
            // without absorbing the next diagnostic or the whole dump.
            if diff
                && !line.starts_with("at ")
                && (line.contains(" !== ")
                    || line.starts_with(['+', '-', '^'])
                    || clean.starts_with("  "))
            {
                if excerpt.len() + clean.len() < 512 {
                    excerpt.push('\n');
                    excerpt.push_str(&clean);
                }
                continue;
            }
            diff = false;
            match frame(line) {
                Some(Frame::Internal) => identified = true,
                Some(Frame::Source(pos)) => {
                    identified = true;
                    if best.is_none() && !dependency(&pos.file) {
                        best = Some(pos);
                        break;
                    }
                }
                None | Some(Frame::Invalid) => break,
            }
        }
        if !identified {
            return (None, false);
        }
        let diagnostic = Diagnostic {
            severity: DiagnosticSeverity::Error,
            code: Some("JAVASCRIPT".into()),
            message: text.to_owned(),
            line: best.as_ref().map(|p| p.line),
            column: best.as_ref().and_then(|p| p.column),
            file: best.map(|p| p.file),
            raw: Some(format!("{raw}{excerpt}")),
            confidence: 0.9,
        };
        (Some(diagnostic), true)
    }
}
