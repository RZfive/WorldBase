//! Check explicit "no tests" reports from planned Go and Rust commands.
//! A single empty package or harness is normal in a multi-target project.
use super::{planned_cargo_test, planned_go_test};
use crate::{error_analyzer::strip_ansi, model::CommandOutcome};
use regex::Regex;
use std::sync::OnceLock;

pub(super) fn rejection(outcome: &CommandOutcome) -> Option<(&'static str, &'static str)> {
    if planned_go_test(&outcome.command) && no_go_tests(&outcome.stdout) {
        Some((
            "go_test_no_coverage",
            "Go reported no test files or no runnable tests in any listed package. Check package selection, build tags and test filters. Do not report this as a passing suite.",
        ))
    } else if planned_cargo_test(&outcome.command) && no_rust_tests(&outcome.stdout) {
        Some((
            "cargo_test_no_coverage",
            "No Rust unit, integration or documentation test passed. Check test targets, filters and ignored tests before reporting success.",
        ))
    } else {
        None
    }
}

// Package reports are tab-separated. Test names, indented log messages
// and unrelated lines must not create package results.
pub(super) fn go_result(line: &str) -> Option<bool> {
    let (status, rest) = line.split_once('\t')?;
    let (package, result) = rest.split_once('\t')?;
    if package.is_empty() || package.contains(char::is_whitespace) {
        return None;
    }
    match status.trim_end() {
        "?" if result == "[no test files]" => Some(false),
        // Includes a cached pass or a regular run with coverage.
        "ok" => Some(!result.ends_with(" [no tests to run]")),
        _ => None,
    }
}

fn no_go_tests(text: &str) -> bool {
    if text.contains("[go test report clipped]") {
        return false;
    }
    let mut empty = false;
    for active in strip_ansi(text).lines().filter_map(go_result) {
        if active {
            return false;
        }
        empty = true;
    }
    empty
}

pub(super) fn rust_result(line: &str) -> Option<bool> {
    static TOTALS: OnceLock<Regex> = OnceLock::new();
    let totals = TOTALS.get_or_init(|| {
        Regex::new(
            r"^test result: ok\. ([0-9]+) passed; 0 failed; [0-9]+ ignored; 0 measured; [0-9]+ filtered out(?:; finished in [0-9]+(?:\.[0-9]+)?s)?$",
        )
        .expect("Rust test summary")
    });
    Some(totals.captures(line.trim_end())?[1].parse::<usize>().ok()? > 0)
}

fn no_rust_tests(text: &str) -> bool {
    if text.contains("[cargo test report clipped]") {
        return false;
    }
    let text = strip_ansi(text);
    let mut seen = false;
    for line in text.lines().filter(|s| s.starts_with("test result: ")) {
        // Keep a real pass, including a later integration or doc test.
        // Unknown harness formats are not proof of an empty run.
        if rust_result(line) != Some(false) {
            return false;
        }
        seen = true;
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        error_analyzer::normalize_outcome,
        model::{VerificationCheckKind, VerificationCommand},
    };

    fn run(program: &str, output: &str) -> CommandOutcome {
        let mut args = vec!["test".into()];
        if program == "go" {
            args.push("./...".into());
        }
        CommandOutcome {
            command: VerificationCommand {
                kind: VerificationCheckKind::Test,
                program: program.into(),
                args,
                required: true,
                description: String::new(),
            },
            exit_code: Some(0),
            stdout: output.into(),
            stderr: String::new(),
            timed_out: false,
            cancelled: false,
            duration_ms: 1,
        }
    }

    const SKIP: &str = "?   \texample.org/mod/pkg\t[no test files]";
    const FILTERED: &str = "ok  \texample.org/mod/foo\t0.003s [no tests to run]";
    const EMPTY: &str = "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s";
    const IGNORED: &str = "test result: ok. 0 passed; 0 failed; 11 ignored; 0 measured; 1 filtered out; finished in 0.00s";
    const PASS: &str = "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.02s";

    #[test]
    fn the_receipt_still_proves_the_only_nonempty_package_or_harness() {
        for (cmd, empty, active) in [
            ("go", SKIP, "ok  \texample.org/test\t0.011s"),
            ("go", FILTERED, "ok  \texample.org/test\t(cached)"),
            ("cargo", IGNORED, PASS),
            ("gradle", "> Task :api:test NO-SOURCE", "> Task :app:test"),
            (
                "gradle",
                "> Task :child:test SKIPPED",
                "> Task :test FROM-CACHE",
            ),
        ] {
            let edge = format!("{empty}\n").repeat(150);
            let original = format!("{edge}\x1b[32m{active}\x1b[0m\n{edge}BUILD SUCCESSFUL in 8s\n");
            let raw = run(cmd, &original);
            assert!(raw.succeeded());
            let shown = crate::verification::verification_stdout(&raw);
            assert!(shown.len() <= 4096);
            assert!(shown.lines().any(|line| line == active), "{cmd}");
            assert!(run(cmd, &shown).succeeded());
            let blank = run(cmd, &format!("{edge}{edge}BUILD SUCCESSFUL in 8s\n"));
            assert!(!blank.succeeded());
            assert!(
                !crate::verification::verification_stdout(&blank).contains("Retained test result")
            );
        }
    }

    #[test]
    fn previews_keep_complete_utf8_and_nonduplicated_edge_results() {
        let body = "段落 📝\n".repeat(2000);
        for original in [
            format!("{PASS}\n{body}\n{EMPTY}"),
            format!("{EMPTY}\n{body}\n{PASS}"),
            format!("{EMPTY}\n{body}\n{PASS}\n{body}\n{IGNORED}"),
        ] {
            let r = run("cargo", &original);
            let shown = crate::verification::verification_stdout(&r);
            assert!(shown.len() <= 4096);
            assert_eq!(shown.matches(PASS).count(), 1);
            assert!(run("cargo", &shown).succeeded());
        }
    }

    #[test]
    fn rejects_go_only_when_every_package_has_no_tests() {
        for text in [
            SKIP.into(),
            FILTERED.into(),
            format!("{SKIP}\r\n{FILTERED}"),
        ] {
            let r = run("go", &text);
            assert!(!r.succeeded());
            assert_eq!(
                normalize_outcome(&r)[0].code.as_deref(),
                Some("go_test_no_coverage")
            );
        }
        for status in [
            "(cached)",
            "0.091s",
            "0.091s\tcoverage: 85.1% of statements",
        ] {
            let pass = format!("ok  \texample.org/mod/bar\t{status}");
            assert!(run("go", &format!("{SKIP}\n{pass}\n{FILTERED}")).succeeded());
        }
    }

    #[test]
    fn rejects_empty_or_ignored_rust_harnesses() {
        let result = run(
            "cargo",
            &format!("running 0 tests\n{EMPTY}\n\n\x1b[32m{IGNORED}\x1b[0m\r\n{EMPTY}"),
        );
        assert!(!result.succeeded());
        assert_eq!(
            normalize_outcome(&result)[0].code.as_deref(),
            Some("cargo_test_no_coverage")
        );
        assert!(!run("cargo", EMPTY).succeeded());
    }

    #[test]
    fn retains_nonempty_integration_and_doc_results_in_any_order() {
        for body in [
            format!("{EMPTY}\n{PASS}\n{EMPTY}"),
            format!("{PASS}\n{IGNORED}"),
            format!("{EMPTY}\n{IGNORED}\n{PASS}"),
            format!("{EMPTY}\n{PASS}\n{}\n{EMPTY}", "log\n".repeat(50000)),
        ] {
            assert!(run("cargo", &body).succeeded());
        }
    }

    #[test]
    fn leaves_unknown_formats_indentation_and_incomplete_logs_alone() {
        for (name, text) in [
            ("go", "test output [no test files]".into()),
            ("go", format!("    {SKIP}")),
            (
                "go",
                format!("{SKIP}\n[go test report clipped]\n{FILTERED}"),
            ),
            ("cargo", format!("  {IGNORED}")),
            ("cargo", format!("{EMPTY}\ntest result: custom runner")),
            ("cargo", format!("{EMPTY}\n[cargo test report clipped]")),
            ("cargo", String::new()),
        ] {
            assert!(run(name, &text).succeeded(), "{name}: {text}");
        }
    }

    #[test]
    fn does_not_override_other_commands_failures_or_cancellation() {
        for (name, text) in [("go", SKIP), ("cargo", EMPTY)] {
            let mut r = run(name, text);
            r.command.kind = VerificationCheckKind::Build;
            assert!(r.succeeded());
            r = run(name, text);
            r.command.args.push("--help".to_string());
            assert!(r.succeeded());
            r = run(name, text);
            r.exit_code = Some(1);
            assert!(super::super::test_rejection(&r).is_none());
            r.exit_code = Some(0);
            r.cancelled = true;
            assert!(super::super::test_rejection(&r).is_none());
            r.cancelled = false;
            r.timed_out = true;
            assert!(super::super::test_rejection(&r).is_none());
        }
    }
}
