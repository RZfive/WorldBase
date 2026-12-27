//! A successful Gradle build can still have skipped every test task, or
//! ignored test failures. Only interpret the Java profile's test invocation.
use crate::error_analyzer::strip_ansi;
use crate::model::{CommandOutcome, VerificationCheckKind, VerificationCommand};
use regex::Regex;
use std::borrow::Cow;
use std::sync::OnceLock;

pub(crate) fn planned(cmd: &VerificationCommand) -> bool {
    cmd.kind == VerificationCheckKind::Test
        && matches!(cmd.program.as_str(), "gradle" | "./gradlew")
        && cmd.args == ["test"]
}

type Problem = (&'static str, &'static str);
const NO_TESTS: Problem = (
    "gradle_test_no_coverage",
    "All reported Gradle test tasks were SKIPPED or NO-SOURCE. Check test source sets, module selection and enablement. Do not report passing tests without coverage.",
);
pub(crate) const FAILURE_CODE: &str = "gradle_test_failed";
const FAILED: Problem = (
    FAILURE_CODE,
    "Gradle reported failing tests despite a zero exit code. Inspect the test report and fix the failure. Check ignoreFailures before relying on the build result.",
);

fn failure(line: &str) -> bool {
    if line.starts_with("There were failing tests. See the report at: ") {
        return true;
    }
    static TOTALS: OnceLock<Regex> = OnceLock::new();
    TOTALS
        .get_or_init(|| {
            Regex::new(r"^[1-9][0-9]* tests? completed, [1-9][0-9]* failed(?:, [0-9]+ skipped)?$")
                .expect("Gradle test totals")
        })
        .is_match(line)
}

pub(super) fn task_result(line: &str) -> Option<bool> {
    let path = line.trim_end().strip_prefix("> Task :")?;
    let task = path.rsplit(':').next()?;
    let (name, status) = task.split_once(' ').unwrap_or((task, ""));
    // UP-TO-DATE and FROM-CACHE can carry valid earlier results.
    (name == "test").then_some(!matches!(status, "SKIPPED" | "NO-SOURCE"))
}

/// JUnit XML under build/test-results/test only describes the root task.
/// Do not infer aggregate test coverage from it for cached, multi-project
/// or clipped output.
pub fn fresh_gradle_root_test(outcome: &CommandOutcome) -> bool {
    if !planned(&outcome.command) || !outcome.succeeded() {
        return false;
    }
    let stdout = strip_ansi(&outcome.stdout);
    let mut ran = false;
    let mut complete = false;
    for line in stdout.lines().map(str::trim_end) {
        if line == "> Task :test" {
            ran = true;
        } else if let Some(task) = line.strip_prefix("> Task :") {
            if task.contains(':') || task_result(line).is_some() {
                return false;
            }
        } else if line.starts_with("BUILD SUCCESSFUL in ") || line == "BUILD SUCCESSFUL" {
            complete = true;
        } else if line == "[gradle test report clipped]" {
            return false;
        }
    }
    ran && complete
}

pub(crate) fn rejection(outcome: &CommandOutcome) -> Option<Problem> {
    if !planned(&outcome.command)
        || outcome.exit_code != Some(0)
        || outcome.cancelled
        || outcome.timed_out
    {
        return None;
    }
    let stdout = strip_ansi(&outcome.stdout);
    let stderr = strip_ansi(&outcome.stderr);
    let mut seen = false;
    let mut active = false;
    let mut failed = false;
    let mut complete = false;
    for line in stdout.lines().chain(stderr.lines()).map(str::trim_end) {
        // Preserve indentation: test logging includes arbitrary user output.
        if let Some(valid) = task_result(line) {
            seen = true;
            active |= valid;
        } else if line == "BUILD SUCCESSFUL" || line.starts_with("BUILD SUCCESSFUL in ") {
            complete = true;
        } else {
            failed |= failure(line);
        }
    }
    if !seen || !complete {
        return None;
    }
    if failed {
        return Some(FAILED);
    }
    // A clipped report may have omitted another subproject's active task.
    (!active && !stdout.contains("[gradle test report clipped]")).then_some(NO_TESTS)
}

/// Keep the failing test and its first frames when long progress logs would
/// otherwise push them out of the receipt and compiler diagnostic parser.
pub(super) fn preview(text: &str) -> Cow<'_, str> {
    let clean = strip_ansi(text);
    if clean.len() > 4096 {
        static TEST: OnceLock<Regex> = OnceLock::new();
        let header = TEST.get_or_init(|| {
            Regex::new(r"(?m)^\S[^\r\n]* > [^\r\n]+ FAILED\r?$").expect("Gradle test failure")
        });
        if let Some(found) = header.find(&clean) {
            let start = found.start();
            let mut head = start.min(660);
            let mut end = (start + 2280).min(clean.len());
            let mut tail = (clean.len() - 960).max(end);
            while !clean.is_char_boundary(head) {
                head -= 1;
            }
            while !clean.is_char_boundary(end) {
                end -= 1;
            }
            while !clean.is_char_boundary(tail) {
                tail += 1;
            }
            return format!(
                "{}\n[Gradle failure excerpt]\n{}\n[Gradle summary]\n{}",
                &clean[..head],
                &clean[start..end],
                &clean[tail..]
            )
            .into();
        }
    }
    super::test_excerpt(text, "gradle test")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error_analyzer::normalize_outcome;

    fn run(body: &str) -> CommandOutcome {
        CommandOutcome {
            command: VerificationCommand {
                program: "gradle".into(),
                args: vec!["test".into()],
                kind: VerificationCheckKind::Test,
                required: true,
                description: String::new(),
            },
            exit_code: Some(0),
            stdout: format!("> Task :processResources NO-SOURCE\n{body}\nBUILD SUCCESSFUL in 2s\n"),
            stderr: String::new(),
            timed_out: false,
            cancelled: false,
            duration_ms: 50,
        }
    }

    #[test]
    fn only_a_fresh_root_test_can_consult_the_standard_junit_directory() {
        assert!(fresh_gradle_root_test(&run(
            "> Task :testClasses\n> Task :test\nA > check SKIPPED"
        )));
        for body in [
            "> Task :test SKIPPED",
            "> Task :test NO-SOURCE",
            "> Task :test UP-TO-DATE",
            "> Task :test FROM-CACHE",
            "> Task :test\n> Task :child:test",
            "> Task :test\n> Task :child:compileTestJava",
            "> Task :test\n[gradle test report clipped]",
        ] {
            assert!(!fresh_gradle_root_test(&run(body)));
        }
    }

    #[test]
    fn rejects_only_inactive_test_tasks_including_nested_modules() {
        for body in [
            "> Task :test NO-SOURCE",
            "> Task :test SKIPPED",
            "\x1b[32m> Task :one:app:test NO-SOURCE\x1b[0m\r\n> Task :two:test SKIPPED",
        ] {
            let mut result = run(body);
            result.command.program = "./gradlew".into();
            assert!(!result.succeeded());
            assert_eq!(
                normalize_outcome(&result)[0].code.as_deref(),
                Some(NO_TESTS.0)
            );
        }
    }

    #[test]
    fn preserves_reused_and_partial_module_runs() {
        for body in [
            "> Task :test UP-TO-DATE",
            "> Task :test FROM-CACHE",
            "> Task :test SKIPPED\n> Task :child:test",
            "> Task :library:test NO-SOURCE\n> Task :app:test FROM-CACHE",
            "> Task :test\nMathTest > negative() SKIPPED",
            "> Task :test NO-SOURCE\n[gradle test report clipped]",
            "> Task :compileTestJava NO-SOURCE\n> Task :testClasses UP-TO-DATE",
            "> Task :testDebugUnitTest SKIPPED",
            "quiet",
        ] {
            assert!(run(body).succeeded(), "{body}");
        }
    }

    #[test]
    fn rejects_ignored_failures_in_either_stream() {
        let a =
            run("> Task :test\nThere were failing tests. See the report at: file:///tmp/report");
        assert!(!a.succeeded());
        assert_eq!(normalize_outcome(&a)[0].code.as_deref(), Some(FAILED.0));
        for msg in [
            "1 test completed, 1 failed",
            "18 tests completed, 1 failed, 17 skipped",
        ] {
            let mut b = run("> Task :api:test");
            b.stderr = format!("\x1b[31m{msg}\x1b[0m\r\n");
            assert_eq!(rejection(&b), Some(FAILED));
        }
    }

    #[test]
    fn ignores_user_log_lines_and_incomplete_or_unrelated_reports() {
        assert!(run("> Task :test\n    1 test completed, 1 failed\n    > Task :test NO-SOURCE\n9 tests completed, 0 failed").succeeded());
        assert!(run("1 test completed, 1 failed").succeeded());
        let mut check = run("> Task :test NO-SOURCE");
        check.stdout = "> Task :test NO-SOURCE".into();
        assert!(check.succeeded());
        for program in ["mvn", "mvnw", "mygradle"] {
            let mut check = run("> Task :test SKIPPED");
            check.command.program = program.into();
            assert!(check.succeeded());
        }
        let mut check = run("> Task :test SKIPPED");
        check.command.args = vec!["build".into()];
        assert!(check.succeeded());
        check.command.args = vec!["test".into()];
        check.command.kind = VerificationCheckKind::Typecheck;
        assert!(check.succeeded());
        check.command.kind = VerificationCheckKind::Test;
        check.timed_out = true;
        assert!(rejection(&check).is_none());
        check.timed_out = false;
        check.cancelled = true;
        assert!(rejection(&check).is_none());
        check.cancelled = false;
        check.exit_code = Some(1);
        assert!(rejection(&check).is_none());
    }

    #[test]
    fn preserves_first_java_stack_frame_in_long_gradle_logs() {
        let noise = "测试🦀".repeat(10000);
        let mut result = run(&format!(
            "> Task :test\n{noise}\nMathTest > check() FAILED\n    at Math.add(Math.java:19)\n{noise}\nThere were failing tests. See the report at: file:///tmp/test"
        ));
        assert!(!result.succeeded());
        let excerpt = crate::verification::verification_stdout(&result);
        assert!(excerpt.contains("at Math.add(Math.java:19)"));
        assert!(excerpt.contains("BUILD SUCCESSFUL"));
        assert!(excerpt.len() < 4096);
        for exit in [0, 1] {
            result.exit_code = Some(exit);
            assert!(normalize_outcome(&result).iter().any(|d| d.line == Some(19)
                && d.file.as_deref() == Some(std::path::Path::new("Math.java"))));
        }
    }
}
