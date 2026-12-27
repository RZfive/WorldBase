//! Check the result of the pytest commands planned by the Python profile.
//! A successful process exit can also mean collection only or no regular
//! tests passed. An explicit summary takes precedence over progress output.
use crate::error_analyzer::strip_ansi;
use crate::model::{CommandOutcome, VerificationCheckKind, VerificationCommand};
use regex::Regex;
use std::sync::OnceLock;

/// This does not authorize any command. The foreground verifier uses it
/// only to decide whether to keep a private, bounded copy of the report.
pub fn is_pytest_invocation(command: &str) -> bool {
    matches!(
        command,
        "pytest"
            | ".venv/bin/pytest -vv"
            | ".venv/Scripts/pytest -vv"
            | "uv run pytest"
            | "poetry run pytest"
    )
}

pub(crate) fn planned(command: &VerificationCommand) -> bool {
    if command.kind != VerificationCheckKind::Test || command.args.len() > 2 {
        return false;
    }
    match command.program.as_str() {
        "pytest" => command.args.is_empty(),
        ".venv/bin/pytest" | ".venv/Scripts/pytest" => command.args == ["-vv"],
        "uv" | "poetry" => command.args == ["run", "pytest"],
        _ => false,
    }
}

type Problem = (&'static str, &'static str);

const NO_PASS: Problem = (
    "pytest_no_coverage",
    "Pytest reported no regular passing tests. Check collection-only settings, skips and expected failures. Preserve the tests and report missing coverage if they cannot run.",
);
const FAILED: Problem = (
    "pytest_reported_failure",
    "Pytest reported failures or errors despite a zero exit code. Inspect the failing tests and check the project's test runner before reporting success.",
);

// Match only pytest's final counts. A warning, a captured print or an
// earlier nested run must not override a later valid summary.
fn summary_problem(line: &str) -> Option<Problem> {
    static SUMMARY: OnceLock<Regex> = OnceLock::new();
    let summary = SUMMARY.get_or_init(|| {
        Regex::new(r"^(?P<counts>.+) in [0-9]+(?:\.[0-9]+)?s(?: \([0-9:]+\))?$")
            .expect("pytest duration")
    });
    let clean = strip_ansi(line);
    let footer = clean.trim().trim_matches('=').trim();
    let counts = summary.captures(footer)?;
    static FILTERED: OnceLock<Regex> = OnceLock::new();
    let filtered = FILTERED.get_or_init(|| {
        Regex::new(r"^[0-9]+/[0-9]+ tests? collected \([0-9]+ deselected\)$")
            .expect("filtered pytest collection")
    });
    if filtered.is_match(&counts["counts"]) {
        return Some(NO_PASS);
    }
    let (mut inactive, mut passed, mut failed) = (false, false, false);
    for field in counts["counts"].split(',').map(str::trim) {
        if field == "no tests ran" || field == "no tests collected" {
            inactive = true;
            continue;
        }
        let (n, category) = field.split_once(' ')?;
        let n = n.parse::<usize>().ok()?;
        match category {
            "failed" | "error" | "errors" => failed |= n > 0,
            "passed" if n > 0 => passed = true,
            "passed" | "test collected" | "tests collected" | "skipped" | "deselected"
            | "xfailed" | "xpassed" => inactive = true,
            "warning" | "warnings" => {}
            _ => return None,
        }
    }
    if failed {
        Some(FAILED)
    } else {
        (inactive && !passed).then_some(NO_PASS)
    }
}

// At -qq the terminal has no summary. Only interpret a complete stream
// consisting solely of skipped/expected markers or collect-only file counts.
// A truncated log or a dot on any prior line invalidates this inference.
fn quiet_inactive(stdout: &str) -> bool {
    static PROGRESS: OnceLock<Regex> = OnceLock::new();
    static FILE: OnceLock<Regex> = OnceLock::new();
    let progress = PROGRESS.get_or_init(|| {
        Regex::new(r"^[sxX]+\s+\[\s*([0-9]{1,3})%\]$").expect("pytest quiet progress")
    });
    let file =
        FILE.get_or_init(|| Regex::new(r"^.+\.py: [1-9][0-9]*$").expect("pytest quiet collection"));
    let (mut count, mut percent) = (false, 0);
    for line in stdout.lines().filter(|s| !s.trim().is_empty()) {
        let clean = strip_ansi(line);
        if let Some(captures) = progress.captures(clean.trim()) {
            let shown = captures[1].parse::<u16>().unwrap_or(101);
            if count || shown > 100 || shown < percent {
                return false;
            }
            percent = shown;
        } else if percent == 0 && file.is_match(clean.trim()) {
            count = true;
        } else {
            return false;
        }
    }
    count || percent == 100
}

pub(crate) fn rejection(outcome: &CommandOutcome) -> Option<Problem> {
    if outcome.exit_code != Some(0)
        || outcome.timed_out
        || outcome.cancelled
        || !planned(&outcome.command)
    {
        return None;
    }
    let last = outcome
        .stdout
        .lines()
        .rev()
        .find(|s| !s.trim().is_empty())?;
    summary_problem(last).or_else(|| quiet_inactive(&outcome.stdout).then_some(NO_PASS))
}
