use std::path::Path;
use worldbase_coding::{
    normalize_outcome,
    verification::{is_pytest_invocation, verification_stdout},
    CommandOutcome, VerificationCheckKind, VerificationCommand,
};

fn run(cmd: &str, stdout: &str, exit: i32) -> CommandOutcome {
    let mut words = cmd.split_ascii_whitespace();
    CommandOutcome {
        command: VerificationCommand {
            program: words.next().unwrap().into(),
            args: words.map(str::to_owned).collect(),
            required: true,
            kind: VerificationCheckKind::Test,
            description: String::new(),
        },
        stdout: stdout.into(),
        stderr: String::new(),
        exit_code: Some(exit),
        timed_out: false,
        cancelled: false,
        duration_ms: 100,
    }
}

#[test]
fn collection_skips_and_expected_failures_are_not_passing_tests() {
    for cmd in [
        "pytest",
        ".venv/bin/pytest -vv",
        ".venv/Scripts/pytest -vv",
        "uv run pytest",
        "poetry run pytest",
    ] {
        assert!(is_pytest_invocation(cmd));
        for summary in [
            "1 test collected",
            "18 tests collected",
            "no tests ran",
            "no tests collected",
            "1 skipped",
            "3 xfailed",
            "0 passed, 9 skipped",
            "5 skipped, 1 xfailed, 3 warnings",
            "5 deselected, 1 warning",
            "1 xpassed",
            "\x1b[1m14 skipped\x1b[0m",
        ] {
            let text = format!(
                "test_thing.py fake run\n1 passed in 0.01s\n==== {summary} in 0.33s ====\r\n\n"
            );
            let outcome = run(cmd, &text, 0);
            assert!(!outcome.succeeded(), "{cmd}: {summary}");
            let d = normalize_outcome(&outcome);
            assert_eq!(d.len(), 1);
            assert_eq!(d[0].code.as_deref(), Some("pytest_no_coverage"));
        }
    }
}

#[test]
fn passing_tests_survive_mixed_outcomes_colour_and_long_duration() {
    for summary in [
        "1 passed in 1.20s",
        "=== 2 passed, 1 xfailed, 1 warning in 61.01s (0:01:01) ===",
        "\x1b[32m= 1 passed\x1b[0m, \x1b[33m4 skipped\x1b[0m in 0.02s =",
        "12 skipped, 8 passed in 0.02s",
    ] {
        let text = format!("1 skipped in 0.00s\n{summary}\n");
        let outcome = run("pytest", &text, 0);
        assert!(outcome.succeeded());
    }
    // A custom backend without the standard footer is not evidence of
    // collection-only or skipped tests.
    assert!(run("pytest", "log: 1 skipped in 0.02s\ncustom format", 0).succeeded());
    assert!(!run("pytest", "1 passed in 0.02s", 1).succeeded());
}

#[test]
fn pytest_detection_is_limited_to_planned_profiles() {
    for cmd in [
        "pytest --version",
        "uv run pytest -q",
        "echo pytest",
        "npm test",
        "./pytest",
    ] {
        assert!(!is_pytest_invocation(cmd));
        assert!(run(cmd, "1 skipped in 0.00s", 0).succeeded());
    }
    let mut result = run("pytest", "1 skipped in 0.00s", 0);
    result.command.kind = VerificationCheckKind::Build;
    assert!(result.succeeded());
    result.command.kind = VerificationCheckKind::Test;
    result.timed_out = true;
    assert!(!result.succeeded());
    assert!(normalize_outcome(&result)
        .iter()
        .all(|d| d.code.as_deref() != Some("pytest_no_coverage")));
}

const FAILED: &str = r#"================== FAILURES ====================
___________________ test_call ___________________
>    invoke()
tests/test_app.py:25:
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _
>    raise ValueError("bad")
E    ValueError: bad

src/a b.py:7: ValueError
wrong.py:10: OtherError
-------------------- Captured stdout call -------------------
E    assert False
invented.py:55: AssertionError
___________________ test_assert ___________________
>    assert False
E    assert False
tests/test_util.py:27: AssertionError
============== short test summary info ==============
FAILED tests/test_app.py::test_call - ValueError
FAILED tests/test_util.py::test_assert - assert False
2 failed in 0.03s
"#;

#[test]
fn pytest_frames_locate_exceptions_and_assertions_even_after_long_progress_output() {
    let stdout = "進捗".repeat(15000) + "\n" + FAILED;
    let result = run(".venv/bin/pytest -vv", &stdout, 1);
    let d = normalize_outcome(&result);
    assert_eq!(d.len(), 2);
    assert_eq!(d[0].file.as_deref(), Some(Path::new("src/a b.py")));
    assert_eq!(d[0].line, Some(7));
    assert_eq!(d[0].message, "ValueError: bad");
    assert_eq!(d[1].file.as_deref(), Some(Path::new("tests/test_util.py")));
    assert_eq!(d[1].line, Some(27));
    assert!(d[1].message.contains("assert False"));
    let shown = verification_stdout(&result);
    assert!(shown.len() < 4096 && shown.ends_with("2 failed in 0.03s\n"));
    let other = run("npm test", &stdout, 1);
    assert_eq!(verification_stdout(&other), stdout);
}

#[test]
fn pytest_locations_are_relative_and_deduplicated_with_bounded_size() {
    let mut text = String::from("======== FAILURES ========\n");
    for path in [
        "../../x.py",
        "/outside.py",
        "C:\\outside.py",
        "..\\outside.py",
        "x.py",
    ] {
        text += &format!("____ case ___\nE    fail\n{path}:7: ValueError\n");
    }
    for n in 1..=200 {
        text += &format!("____ case ___\nE    fail\nx.py:{n}: ValueError\n");
    }
    let result = run("pytest", &text, 1);
    let d = normalize_outcome(&result);
    assert_eq!(d.len(), 64);
    assert_eq!(d[0].line, Some(7));
    assert_eq!(d[63].line, Some(64));
    assert!(d
        .iter()
        .all(|item| item.file.as_deref() == Some(Path::new("x.py"))));
    assert!(serde_json::to_vec(&d).unwrap().len() <= 15_001);
}

#[test]
fn zero_exit_code_does_not_cancel_reported_failures() {
    for summary in [
        "1 failed, 7 passed in 0.23s",
        "1 passed, 2 errors in 5.43s",
        "1 error in 5s",
    ] {
        let result = run("pytest", summary, 0);
        assert!(!result.succeeded());
        assert_eq!(
            normalize_outcome(&result)[0].code.as_deref(),
            Some("pytest_reported_failure")
        );
    }
    assert!(run("pytest", "0 failed, 1 passed in 0.5s", 0).succeeded());
}

#[test]
fn pytest_quiet_progress_requires_the_entire_stream() {
    for text in [
        "sx      [100%]\n",
        "\x1b[33msx\x1b[0m  [  4%]\nx   [100%]\n",
        "test_math.py: 2\ntest_utils.py: 5\n\n",
        "=== 3/4 tests collected (1 deselected) in 0.02s ===",
    ] {
        assert!(!run("pytest", text, 0).succeeded(), "{text}");
    }
    for text in [
        ".ss [ 30%]\nsx [100%]\n",
        "s    [ 20%]\n",
        "s  [100%]\n.  [100%]\n",
        "[pytest report clipped]\ns   [100%]\n",
        "log text\nx [100%]\n",
        "s [ 75%]\ns [ 50%]\ns [100%]\n",
    ] {
        assert!(run("pytest", text, 0).succeeded(), "{text}");
    }
}

#[test]
fn pytest_short_tracebacks_prefer_the_last_frame_and_ignore_external_frames() {
    let text = "==== FAILURES ====\n____ test_ok ____\ncase.py:4: in test_ok\n\
        helpers.py:37: in check_chain\n    assert x\nE   AssertionError\n\
        ____ test_other ____\ncase.py:7: in test_other\n\
        ../lib/runner.py:15: in run\nE   ValueError\n\
        ==== short test summary info ====\n";
    let result = run("pytest", text, 1);
    let d = normalize_outcome(&result);
    assert_eq!(d.len(), 1);
    assert_eq!(d[0].file.as_deref(), Some(Path::new("helpers.py")));
    assert_eq!(d[0].line, Some(37));
}
