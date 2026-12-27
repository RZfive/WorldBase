use std::path::PathBuf;
use worldbase_coding::{
    error_analyzer::normalize_outcome, CommandOutcome, DiagnosticSeverity, VerificationCheckKind,
    VerificationCommand,
};

fn outcome(stdout: &str, stderr: &str, exit_code: i32) -> CommandOutcome {
    CommandOutcome {
        command: VerificationCommand {
            kind: VerificationCheckKind::Test,
            program: "cargo".into(),
            args: vec!["test".into()],
            required: true,
            description: "fixture".into(),
        },
        exit_code: Some(exit_code),
        stdout: stdout.into(),
        stderr: stderr.into(),
        timed_out: false,
        cancelled: false,
        duration_ms: 10,
    }
}

#[test]
fn pairs_error_header_with_following_location() {
    let stderr = "\
error[E0308]: mismatched types
  --> src/main.rs:10:5
   |
10 |     let x: u32 = \"text\";
   |                  ^^^^^^ expected `u32`, found `&str`";

    let diagnostics = normalize_outcome(&outcome("", stderr, 1));
    assert_eq!(diagnostics.len(), 1, "{diagnostics:#?}");

    let diagnostic = &diagnostics[0];
    assert_eq!(diagnostic.severity, DiagnosticSeverity::Error);
    assert_eq!(diagnostic.code.as_deref(), Some("E0308"));
    assert_eq!(diagnostic.message, "mismatched types");
    assert_eq!(
        diagnostic.file.as_deref(),
        Some(PathBuf::from("src/main.rs").as_path())
    );
    assert_eq!(diagnostic.line, Some(10));
    assert_eq!(diagnostic.column, Some(5));
    assert_eq!(diagnostic.confidence, 0.95);
    assert_eq!(
        diagnostic.raw.as_deref(),
        Some("error[E0308]: mismatched types")
    );
}

#[test]
fn parses_warning_header_with_location() {
    let stderr = "\
warning: unused variable: x
  --> src/lib.rs:3:9
  |
3 |     let x = 1;
  |         ^ help: if this is intentional, prefix it with an underscore";

    let diagnostics = normalize_outcome(&outcome("", stderr, 0));
    assert_eq!(diagnostics.len(), 1, "{diagnostics:#?}");

    let diagnostic = &diagnostics[0];
    assert_eq!(diagnostic.severity, DiagnosticSeverity::Warning);
    assert_eq!(diagnostic.code.as_deref(), Some("RUSTC"));
    assert_eq!(diagnostic.message, "unused variable: x");
    assert_eq!(
        diagnostic.file.as_deref(),
        Some(PathBuf::from("src/lib.rs").as_path())
    );
    assert_eq!(diagnostic.line, Some(3));
    assert_eq!(diagnostic.column, Some(9));
    assert_eq!(diagnostic.confidence, 0.95);
    assert_eq!(
        diagnostic.raw.as_deref(),
        Some("warning: unused variable: x")
    );
}

#[test]
fn parses_rustc_short_form_and_compile_summary() {
    let stderr = "\
src/main.rs:10:5: error[E0308]: mismatched types
error: could not compile `demo` due to 1 previous error";

    let diagnostics = normalize_outcome(&outcome("", stderr, 1));
    assert_eq!(diagnostics.len(), 2, "{diagnostics:#?}");

    let short = &diagnostics[0];
    assert_eq!(short.severity, DiagnosticSeverity::Error);
    assert_eq!(short.code.as_deref(), Some("E0308"));
    assert_eq!(short.message, "mismatched types");
    assert_eq!(
        short.file.as_deref(),
        Some(PathBuf::from("src/main.rs").as_path())
    );
    assert_eq!(short.line, Some(10));
    assert_eq!(short.column, Some(5));
    assert_eq!(short.confidence, 0.95);

    let summary = &diagnostics[1];
    assert_eq!(summary.severity, DiagnosticSeverity::Error);
    assert_eq!(summary.code.as_deref(), Some("RUSTC"));
    assert_eq!(
        summary.message,
        "could not compile `demo` due to 1 previous error"
    );
    assert_eq!(summary.confidence, 0.95);
}

#[test]
fn parses_cargo_test_failures_and_panics_with_lower_confidence() {
    let stdout = "\
running 2 tests
test tests::pass ... ok
test tests::foo ... FAILED";

    let stderr = "\
thread 'tests::foo' panicked at src/lib.rs:10:5:
assertion `left == right` failed";
    let diagnostics = normalize_outcome(&outcome(stdout, stderr, 1));
    assert_eq!(diagnostics.len(), 2, "{diagnostics:#?}");

    let failure = &diagnostics[0];
    assert_eq!(failure.severity, DiagnosticSeverity::Error);
    assert_eq!(failure.code.as_deref(), Some("TEST"));
    assert_eq!(failure.message, "Test failed: tests::foo");
    assert_eq!(failure.file, None);
    assert_eq!(failure.line, None);
    assert_eq!(failure.confidence, 0.7);
    assert_eq!(failure.raw.as_deref(), Some("test tests::foo ... FAILED"));

    let panic = &diagnostics[1];
    assert_eq!(panic.severity, DiagnosticSeverity::Error);
    assert_eq!(panic.code.as_deref(), Some("TEST"));
    assert_eq!(panic.message, "thread 'tests::foo' panicked");
    assert_eq!(
        panic.file.as_deref(),
        Some(PathBuf::from("src/lib.rs").as_path())
    );
    assert_eq!(panic.line, Some(10));
    assert_eq!(panic.column, Some(5));
    assert_eq!(panic.confidence, 0.7);
    assert_eq!(
        panic.raw.as_deref(),
        Some("thread 'tests::foo' panicked at src/lib.rs:10:5:")
    );
}

#[test]
fn preserves_output_order_across_mixed_rust_diagnostics() {
    let stderr = "\
src/short.rs:1:2: warning: short form
error[E0308]: mismatched types
  --> src/main.rs:10:5
warning: unused variable: `x`
  --> src/lib.rs:3:9
test tests::foo ... FAILED
thread 'main' panicked at src/main.rs:4:7:
error: could not compile `demo` due to 1 previous error";

    let diagnostics = normalize_outcome(&outcome("", stderr, 1));
    assert_eq!(
        diagnostics
            .iter()
            .map(|diagnostic| diagnostic.code.as_deref())
            .collect::<Vec<_>>(),
        vec![
            Some("RUSTC"),
            Some("E0308"),
            Some("RUSTC"),
            Some("TEST"),
            Some("TEST"),
            Some("RUSTC"),
        ]
    );
    assert_eq!(
        diagnostics
            .iter()
            .map(|diagnostic| diagnostic.message.as_str())
            .collect::<Vec<_>>(),
        vec![
            "short form",
            "mismatched types",
            "unused variable: `x`",
            "Test failed: tests::foo",
            "thread 'main' panicked",
            "could not compile `demo` due to 1 previous error",
        ]
    );
}

#[test]
fn ignores_malformed_lines_and_non_diagnostics() {
    let stderr = "\
     |
note: expected one of `;` or `,`
help: consider adding a semicolon
not a diagnostic
thread 'main' panicked at not-a-location";

    let diagnostics = normalize_outcome(&outcome("", stderr, 0));
    assert!(diagnostics.is_empty(), "{diagnostics:#?}");
}

#[test]
fn parses_numbered_threads_without_confusing_the_id_with_the_file_position() {
    let text = "thread 'tests::parse' (8736177) panicked at src/input file.rs:27:11:\nexpected 2";
    let errors = normalize_outcome(&outcome(text, "", 101));
    assert_eq!(errors.len(), 1);
    let error = &errors[0];
    assert_eq!(error.code.as_deref(), Some("TEST"));
    assert_eq!(error.message, "thread 'tests::parse' panicked");
    assert_eq!(
        error.file.as_deref(),
        Some(std::path::Path::new("src/input file.rs"))
    );
    assert_eq!((error.line, error.column), (Some(27), Some(11)));
    let windows = r"thread 'two' (14) panicked at C:\src\main.rs:8:7:";
    let diag = normalize_outcome(&outcome("", windows, 101));
    assert_eq!(diag[0].file, Some(PathBuf::from(r"C:\src\main.rs")));
}

#[test]
fn arbitrary_parenthesized_text_is_not_a_rust_thread_id() {
    for id in ["", "-1", "worker", "1.0", "1 2"] {
        let stdout = format!("thread 'x' ({id}) panicked at src/lib.rs:4:5:");
        let errors = normalize_outcome(&outcome(&stdout, "", 101));
        assert!(errors.iter().all(|d| d.file.is_none()));
    }
}

#[test]
fn large_cargo_output_preserves_sites_in_the_middle_and_limits_repeated_assertions() {
    let prefix = "noise".repeat(18000);
    let header = "\u{1b}[33mthread 'test' (81) panicked at src/lib.rs:8:5:\u{1b}[0m\n";
    let fail = format!("{header}assertion failed: value > 0\n");
    let duplicate = fail.repeat(100);
    let body = format!(
        "{prefix}\n{duplicate}thread 'case' panicked at src/lib.rs:8:11:\nsecond\n{prefix}"
    );
    let command = outcome(&body, "", 101);
    let errors = normalize_outcome(&command);
    assert_eq!(errors.len(), 2);
    assert_eq!(errors[0].column, Some(5));
    assert_eq!(errors[1].column, Some(11));
    assert!(errors[0].message.contains("assertion failed: value"));
    let excerpt = worldbase_coding::verification::verification_stdout(&command);
    assert!(excerpt.len() <= 4096);
    assert!(!excerpt.contains("assertion failed:"));
    assert!(excerpt.contains("cargo test output shortened"));
}

#[test]
fn rust_limits_are_specific_to_planned_tests_and_bound_unique_panics() {
    let mut text = "repeat".repeat(1000);
    for n in 1..=100 {
        text.push_str(&format!(
            "\nthread 'case' ({n}) panicked at src/lib.rs:{n}:5:\nreason\n"
        ));
    }
    let mut command = outcome(&text, "", 101);
    let errors = normalize_outcome(&command);
    assert_eq!(errors.len(), 32);
    assert_eq!(errors.last().unwrap().line, Some(32));
    command.command.args = vec!["check".into()];
    assert_eq!(
        worldbase_coding::verification::verification_stdout(&command),
        text
    );
}
