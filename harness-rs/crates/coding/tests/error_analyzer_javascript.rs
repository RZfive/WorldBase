use std::path::Path;
use worldbase_coding::{
    analyze_diagnostics, error_analyzer::normalize_outcome, CommandOutcome, Diagnostic,
    ErrorCategory, VerificationCheckKind, VerificationCommand,
};

fn parse(stderr: &str) -> Vec<Diagnostic> {
    normalize_outcome(&CommandOutcome {
        command: VerificationCommand {
            kind: VerificationCheckKind::Test,
            program: "npm".into(),
            args: vec!["test".into()],
            required: true,
            description: "fixture".into(),
        },
        exit_code: Some(1),
        stdout: String::new(),
        stderr: stderr.into(),
        timed_out: false,
        cancelled: false,
        duration_ms: 10,
    })
}

#[test]
fn the_exception_and_first_application_frame_are_one_diagnostic() {
    let errors = parse(
        r#"node:assert:95
  throw new AssertionError(obj);
  ^
AssertionError [ERR_ASSERTION]: 6 == 5
    at equal (node:assert:12:10)
    at check (/work/node_modules/check/index.js:2:9)
    at Object.<anonymous> (/work/ops (batch)/test/next.cjs:4:17)
    at Module._compile (node:internal/modules/cjs/loader:1562:14)
    at node:internal/main/run_main_module:36:49 {
  actual: 6,
  expected: 5
}"#,
    );
    assert_eq!(errors.len(), 1, "{errors:?}");
    let error = &errors[0];
    assert_eq!(error.code.as_deref(), Some("JAVASCRIPT"));
    assert_eq!(
        error.file.as_deref(),
        Some(Path::new("/work/ops (batch)/test/next.cjs"))
    );
    assert_eq!((error.line, error.column), (Some(4), Some(17)));
    assert_eq!(error.message, "AssertionError [ERR_ASSERTION]: 6 == 5");
    assert_eq!(
        analyze_diagnostics(&errors).primary_category,
        ErrorCategory::Test
    );
}

#[test]
fn browser_and_node_errors_do_not_swallow_the_next_compiler_diagnostic() {
    let errors = parse(
        r#"TypeError: Cannot read properties of undefined
    at async file:///work/src/job.mts:63:10
    at run (/work/entry.js:4:7)
src/widget.ts(7,11): error TS2304: Cannot find name 'Widget'.
ReferenceError: x is not defined
    at C:\Project Folder\src\worker.tsx:2:3
java.lang.RuntimeException: different task
    at java.base/java.lang.Thread.run(Thread.java:833)"#,
    );
    let codes: Vec<_> = errors
        .iter()
        .map(|e| e.code.as_deref().unwrap_or("-"))
        .collect();
    assert_eq!(
        codes,
        ["JAVASCRIPT", "TS2304", "JAVASCRIPT", "JAVA", "JAVA"]
    );
    assert_eq!(
        errors[0].file.as_deref(),
        Some(Path::new("/work/src/job.mts"))
    );
    assert_eq!(
        errors[2].file.as_deref(),
        Some(Path::new(r"C:\Project Folder\src\worker.tsx"))
    );
    assert_eq!(
        analyze_diagnostics(&errors[..1]).primary_category,
        ErrorCategory::Runtime
    );
}

#[test]
fn node_syntax_errors_use_the_code_excerpt_but_python_keeps_its_own_trace() {
    let errors = parse("file:///repo/src/odd.mjs:12\nexport const n = ;\n                 ^\n\nSyntaxError: Unexpected token ';'\n    at compileSourceTextModule (node:internal/modules/esm/utils:338:16)\n");
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(
        errors[0].file.as_deref(),
        Some(Path::new("/repo/src/odd.mjs"))
    );
    assert_eq!(errors[0].line, Some(12));
    assert_eq!(
        analyze_diagnostics(&errors).primary_category,
        ErrorCategory::Syntax
    );
    let python = parse("SyntaxError: unexpected EOF while parsing\n");
    assert_eq!(python[0].code.as_deref(), Some("PYTHON"));
}

#[test]
fn node_internal_frames_are_not_files_and_unrelated_text_does_not_invent_an_error() {
    let errors = parse("Error: EPERM: operation not permitted, open 'module'\n    at Object.readFileSync (node:fs:441:20)\n    at Module._load (node:internal/modules/cjs/loader:1246:12)\n");
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0].code.as_deref(), Some("JAVASCRIPT"));
    assert_eq!(errors[0].file, None);
    assert!(errors[0].message.contains("EPERM"));
    for text in [
        "Error: a sample with no stack\n",
        "TypeError: interrupted\nUnrelated text\n    at fn (src/next.ts:2:3)\n",
        "at Object.trace (node:internal/fake:1:2)\n",
        "Error: not enough evidence\n    at fn (src/next.ts:0:4)\n",
    ] {
        assert!(parse(text).iter().all(|e| e.code.is_none()), "{text}");
    }
}

#[test]
fn strict_equality_diffs_are_kept_near_their_source_until_a_new_failure() {
    for (diff, needle) in [
        ("6 !== 5", "6 !== 5"),
        (
            "+ actual - expected\n\n  {\n+  count: 3,\n-  count: 4,\n   busy: true\n  }",
            "count: 3",
        ),
    ] {
        let log = format!("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n{diff}\n\n    at Object.<anonymous> (/work/tests/process.cjs:5:13)\n    at Module._compile (node:internal/modules/cjs/loader:1562:14)\n");
        let errors = parse(&log);
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert_eq!(
            errors[0].file.as_deref(),
            Some(Path::new("/work/tests/process.cjs"))
        );
        assert!(errors[0].raw.as_ref().unwrap().contains(needle));
    }
    let text =
        "AssertionError [ERR_ASSERTION]: stopped\nnext failure\n    at other (/src/wrong.js:4:1)";
    assert_eq!(parse(text)[0].file, None);
}

const NODE_TAP: &str = r#"TAP version 13
# Subtest: shop
    # Subtest: sum
    not ok 1 - sum
      ---
      duration_ms: 0.123
      type: 'test'
      location: '/work/sample.test.mjs:5:3'
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:

        -1 !== 5
      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      expected: 5
      actual: -1
      operator: 'strictEqual'
      stack: |-
        TestContext.<anonymous> (file:///work/sample.test.mjs:5:25)
        Test.runInAsyncScope (node:async_hooks:214:14)
      ...
    # Subtest: type
    not ok 2 - type
      ---
      type: 'test'
      location: '/work/sample.test.mjs:6:3'
      failureType: 'testCodeFailure'
      error: 'bad price'
      code: 'ERR_TEST_FAILURE'
      name: 'TypeError'
      stack: |-
        Object.fn (node:fs:1:3)
        helper (/work/node_modules/helper/index.js:9:8)
        other (file:///work/sum.mjs:2:32)
        TestContext.<anonymous> (file:///work/sample.test.mjs:6:19)
      ...
    1..2
not ok 1 - shop
  ---
  type: 'suite'
  location: '/work/sample.test.mjs:4:1'
  failureType: 'subtestsFailed'
  error: '2 subtests failed'
  ...
1..1"#;

#[test]
fn node_tap_uses_application_frames_and_keeps_the_expected_and_actual_values() {
    let errors = parse(NODE_TAP);
    assert_eq!(errors.len(), 2, "{errors:?}");
    let (a, b) = (&errors[0], &errors[1]);
    assert_eq!(a.code.as_deref(), Some("NODE_TEST_FAILURE"));
    assert_eq!(a.file.as_deref(), Some(Path::new("/work/sample.test.mjs")));
    assert_eq!((a.line, a.column), (Some(5), Some(25)));
    assert!(a
        .message
        .contains("sum (AssertionError). Expected 5, received -1"));
    assert_eq!(b.code, a.code);
    assert_eq!(b.file.as_deref(), Some(Path::new("/work/sum.mjs")));
    assert_eq!((b.line, b.column), (Some(2), Some(32)));
    assert!(b.message.contains("type (TypeError). bad price"));
    assert_eq!(
        analyze_diagnostics(&errors).primary_category,
        ErrorCategory::Test
    );
}

#[test]
fn node_tap_ignores_unrelated_reports_todos_and_parent_suites() {
    let valid = "not ok 1 - slow\n  ---\n  type: 'test'\n  location: 'test/slow.cjs:9:5'\n  failureType: 'testTimeoutFailure'\n  error: 'too slow'\n  ...";
    let error = &parse(valid)[0];
    assert_eq!(error.file.as_deref(), Some(Path::new("test/slow.cjs")));
    assert_eq!((error.line, error.column), (Some(9), Some(5)));
    for report in [
        valid.replace("not ok 1 - slow", "not ok 1 - slow # TODO"),
        valid.replace("not ok 1 - slow", "not ok 1 - slow # SKIP"),
        valid.replace("testTimeoutFailure", "subtestsFailed"),
        valid.replace("type: 'test'", "type: 'suite'"),
        valid.replace("test/slow.cjs:9:5", "node:internal:2:1"),
        valid.replace("  ---", ""),
        "not ok 1 - compiler failed\n  ---\n  error: 'bad build'\n  ...".into(),
    ] {
        assert!(
            parse(&report)
                .iter()
                .all(|e| e.code.as_deref() != Some("NODE_TEST_FAILURE")),
            "{report}"
        );
    }
    let mixed = format!("{valid}\nsrc/index.ts(2,3): error TS2304: Cannot find name 'n'.");
    let errors = parse(&mixed);
    assert_eq!(errors.len(), 2, "{errors:?}");
    assert_eq!(errors[1].code.as_deref(), Some("TS2304"));
    let todo = valid.replace("slow\n", "slow # TODO\n");
    assert!(parse(&todo)
        .iter()
        .all(|e| e.code.as_deref() != Some("RUSTC")));
    let noisy = valid.replace("too slow", &"慢".repeat(1000));
    let bounded = &parse(&noisy)[0];
    assert!(bounded.message.chars().count() < 220);
    assert!(bounded.message.ends_with('…'));
}
