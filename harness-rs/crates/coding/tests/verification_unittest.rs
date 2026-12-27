use anyhow::Result;
use async_trait::async_trait;
use std::fs;
use worldbase_coding::{
    detect_profile, select_minimal_profile, verification_evidence_from_value,
    verification_runner::{run_profile, VerificationExecutor},
    CommandOutcome, ProjectKind, VerificationCheckKind, VerificationCommand,
};

const CASE: &str =
    "import unittest\nclass Cart(unittest.TestCase):\n    def test_add(self): pass\n";

#[test]
fn standalone_modules_are_sorted_and_only_scheduled_for_code_changes() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    fs::write(root.join("helper.py"), "pass").unwrap();
    fs::write(root.join("test_totals.py"), CASE).unwrap();
    fs::write(
        root.join("cart_test.py"),
        "from unittest import TestCase\nclass Price(TestCase):\n    def test_tax(self): pass\n",
    )
    .unwrap();
    let plan = detect_profile(root).unwrap();
    assert_eq!(plan.project_kind, ProjectKind::Python);
    assert_eq!(plan.commands.len(), 1);
    let command = &plan.commands[0];
    assert_eq!(command.kind, VerificationCheckKind::Test);
    assert!(command.required);
    assert_eq!(
        command.args,
        ["-B", "-m", "unittest", "cart_test", "test_totals"]
    );
    assert_eq!(
        select_minimal_profile(&plan, &["helper.py".into()])
            .commands
            .len(),
        1
    );
    assert!(select_minimal_profile(&plan, &["README.md".into()])
        .commands
        .is_empty());
    fs::write(root.join("pytest.ini"), "[pytest]\n").unwrap();
    assert_eq!(detect_profile(root).unwrap().commands[0].program, "pytest");
    fs::write(
        root.join("package.json"),
        r#"{"scripts":{"test":"node check.js"}}"#,
    )
    .unwrap();
    assert_eq!(
        detect_profile(root).unwrap().project_kind,
        ProjectKind::FrontendNode
    );
}

#[test]
fn discovery_is_scoped_to_a_single_unambiguous_suite() {
    let root = tempfile::tempdir().unwrap();
    let tests = root.path().join("tests");
    fs::create_dir(&tests).unwrap();
    fs::write(tests.join("test_count.py"), CASE).unwrap();
    let profile = || detect_profile(root.path()).unwrap();
    assert_eq!(
        profile().commands[0].args,
        ["-B", "-m", "unittest", "discover", "-s", "tests"]
    );
    fs::write(tests.join("__init__.py"), "").unwrap();
    assert_eq!(
        profile().commands[0].args,
        ["-B", "-m", "unittest", "tests.test_count"]
    );
    fs::write(root.path().join("test_extra.py"), CASE).unwrap();
    assert!(profile().commands.is_empty());
}

#[test]
fn test_case_imports_accept_grouping_and_aliases_but_not_similar_or_shadowed_names() {
    let dir = tempfile::tempdir().unwrap();
    for (imports, base, expected) in [
        ("import unittest, sys", "unittest.TestCase", true),
        ("import os, unittest as ut", "ut.TestCase", true),
        (
            "from unittest import (TestCase as Suite, skip)",
            "Suite",
            true,
        ),
        (
            "from unittest import IsolatedAsyncioTestCase",
            "IsolatedAsyncioTestCase",
            true,
        ),
        ("from pretend import TestCase", "TestCase", false),
        ("from .unittest import TestCase", "TestCase", false),
        ("from helper import unittest", "unittest.TestCase", false),
        (
            "import unittest as ut\nimport helper as ut",
            "ut.TestCase",
            false,
        ),
        ("import helper as unittest", "unittest.TestCase", false),
        ("import unittest, pytest", "unittest.TestCase", false),
        ("import unittest as ut", "unittest.TestCase", false),
    ] {
        let script = format!("{imports}\nclass Cases({base}):\n    def test_one(self): pass\n");
        fs::write(dir.path().join("test_alias.py"), script).unwrap();
        let detected = detect_profile(dir.path()).unwrap();
        assert_eq!(!detected.commands.is_empty(), expected, "{imports}");
    }
}

#[test]
fn a_sibling_package_can_shadow_a_module() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("tests.py"), CASE).unwrap();
    assert_eq!(detect_profile(root.path()).unwrap().commands.len(), 1);
    fs::create_dir(root.path().join("tests")).unwrap();
    fs::write(root.path().join("tests/__init__.py"), "").unwrap();
    assert!(detect_profile(root.path()).unwrap().commands.is_empty());
}

#[test]
fn never_treat_strings_partial_code_or_mixed_frameworks_as_standard_library_suites() {
    for text in [
        "\"\"\"import unittest\nclass T(unittest.TestCase):\n def test_one(self): pass\n\"\"\""
            .into(),
        CASE.replace("TestCase", "Mock"),
        CASE.replace("test_add", "check_add"),
        CASE.replace("test_add(", "test_add"),
        format!("{CASE}def test_pytest(): pass\n"),
        format!("{CASE}def load_tests(loader, tests, pattern): pass\n"),
        format!("{CASE}import pytest\n"),
        format!("{CASE}{}", "#".repeat(131072)),
    ] {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("test_demo.py"), text).unwrap();
        assert!(detect_profile(dir.path()).unwrap().commands.is_empty());
    }
}

#[test]
fn arbitrary_filenames_never_enter_the_verification_command() {
    for name in [
        "test-demo.py",
        "test now.py",
        "test.a.py",
        "test;echo.py",
        "test$HOME.py",
        "test&foo.py",
    ] {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(name), CASE).unwrap();
        assert!(
            detect_profile(dir.path()).unwrap().commands.is_empty(),
            "{name}"
        );
    }
}

#[cfg(unix)]
#[test]
fn test_file_and_directory_links_are_not_followed() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let path = other.path().join("test_suite.py");
    fs::write(&path, CASE).unwrap();
    let file = dir.path().join("test_suite.py");
    std::os::unix::fs::symlink(path, &file).unwrap();
    assert!(detect_profile(dir.path()).unwrap().commands.is_empty());
    fs::remove_file(file).unwrap();
    std::os::unix::fs::symlink(other.path(), dir.path().join("tests")).unwrap();
    assert!(detect_profile(dir.path()).unwrap().commands.is_empty());
}

struct Reply(&'static str);

#[async_trait]
impl VerificationExecutor for Reply {
    async fn execute(&self, command: &VerificationCommand, _: u64) -> Result<CommandOutcome> {
        Ok(CommandOutcome {
            command: command.clone(),
            exit_code: Some(0),
            stdout: String::new(),
            stderr: self.0.into(),
            cancelled: false,
            timed_out: false,
            duration_ms: 1,
        })
    }
}

#[tokio::test]
async fn no_tests_and_all_skipped_are_not_evidence_even_if_the_runner_exits_zero() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("test_case.py"), CASE).unwrap();
    let profile = detect_profile(root.path()).unwrap();
    for (text, expected) in [
        ("Ran 0 tests in 0.000s\n\nOK\n", false),
        ("Ran 3 tests in 0.014s\n\nOK (skipped=3)\n", false),
        ("OK", false),
        ("unrelated output\n", false),
        ("Ran 2 tests in 0.020s\nFAIL\n", false),
        ("Ran 2 tests in 0.020s\nOK (errors=1)\n", false),
        ("Ran 2 tests in 0.020s\nOK (skipped=1, skipped=1)\n", false),
        (
            "Ran 2 tests in 0.020s\nOK (skipped=1, expected failures=2)\n",
            false,
        ),
        (
            "Ran 2 tests in 0.020s\nOK (skipped=1, expected failures=1)\n",
            false,
        ),
        ("Ran 2 tests in 0.020s\nOK (expected failures=2)\n", false),
        (
            "Ran 3 tests in 0.020s\nOK (skipped=1, expected failures=1)\n",
            true,
        ),
        ("Ran 2 tests in 0.020s\nOK (skipped=1)\n", true),
        ("Ran 1 test in 0.001s\r\n\r\nOK\r\n", true),
    ] {
        let proof = run_profile(&profile, &Reply(text), 1).await;
        assert_eq!(proof.passed, expected, "{text}");
        assert_eq!(proof.succeeded(), expected, "{text}");
        assert_eq!(proof.outcomes[0].exit_code, Some(0));
        if !expected {
            assert_eq!(
                proof.diagnostics[0].code.as_deref(),
                Some("unittest_no_coverage")
            );
        }
        let prior = &profile.commands[0];
        let payload = serde_json::json!({"passed":true,"outcomes":[{
            "program":prior.program,"kind":"test","args":prior.args,"required":true,
            "exitCode":0,"stderr":text
        }]});
        assert_eq!(
            verification_evidence_from_value(&payload)
                .unwrap()
                .succeeded(),
            expected
        );
    }
}

#[test]
fn standard_unittest_reports_preserve_the_tail_and_the_innermost_project_frame() -> Result<()> {
    use worldbase_coding::{
        normalize_outcome,
        verification::{project_stderr, verification_stderr, verification_stdout},
    };
    let root = tempfile::tempdir()?;
    fs::write(root.path().join("test_case.py"), CASE)?;
    let cmd = detect_profile(root.path())?.commands.remove(0);
    let inside = root.path().join("test_case.py");
    let module = root.path().join("api.py");
    let external = std::env::temp_dir().join("runtime").join("json.py");
    let log = format!(
        "{}\nFAIL: test_parse (test_case.Test)\n-----\nTraceback (most recent call last):\n\
         \x20 File \"{}\", line 47, in test_parse\n\
         \x20 File \"{}\", line 9, in load\n\
         \x20 File \"{}\", line 193, in parse\nValueError: invalid field\n\
         -----\nRan 1 test in 0.001s\n\nFAILED (failures=1)\n",
        "测试".repeat(12000),
        inside.display(),
        module.display(),
        external.display()
    );
    let mut outcome = CommandOutcome {
        stderr: project_stderr(&cmd, root.path(), &log),
        command: cmd,
        exit_code: Some(1),
        stdout: "x".repeat(5000),
        timed_out: false,
        cancelled: false,
        duration_ms: 10,
    };
    let d = normalize_outcome(&outcome);
    assert_eq!(d.len(), 1);
    assert_eq!(d[0].file.as_deref(), Some(std::path::Path::new("api.py")));
    assert_eq!(d[0].line, Some(9));
    assert_eq!(d[0].message, "ValueError: invalid field");
    assert!(verification_stderr(&outcome).len() <= 4096);
    assert!(verification_stdout(&outcome).len() <= 4096);
    assert!(verification_stderr(&outcome).ends_with("FAILED (failures=1)\n"));
    outcome.exit_code = Some(0);
    outcome.stderr = format!("{}\nRan 1 test in 0.002s\n\nOK\n", "y".repeat(90_000));
    assert!(outcome.succeeded());
    outcome.stderr = verification_stderr(&outcome).into_owned();
    assert!(outcome.succeeded());
    Ok(())
}

#[test]
fn unrelated_python_commands_and_non_frame_output_keep_the_original_paths() -> Result<()> {
    use worldbase_coding::verification::project_stderr;
    let root = tempfile::tempdir()?;
    fs::write(root.path().join("test_case.py"), CASE)?;
    let mut command = detect_profile(root.path())?.commands.remove(0);
    let source = root.path().join("example.py");
    let user_output = format!("made a change in {}\n", source.display());
    assert_eq!(
        project_stderr(&command, root.path(), &user_output),
        user_output
    );
    command.args = vec!["-m".into(), "compileall".into()];
    let log = format!("  File \"{}\", line 7\n", source.display());
    assert_eq!(project_stderr(&command, root.path(), &log), log);
    Ok(())
}
