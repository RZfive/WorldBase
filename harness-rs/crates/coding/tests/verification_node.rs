use anyhow::Result;
use async_trait::async_trait;
use std::{fs, process::Command};
use worldbase_coding::{
    detect_profile, select_minimal_profile, verification_evidence_from_value,
    verification_runner::{run_profile, VerificationExecutor},
    CommandOutcome, ProjectKind, VerificationCheckKind, VerificationCommand,
};

const ES: &str = "import {test} from 'node:test'; test('unit',()=>{});";
const JS: &str = "const {test} = require('node:test'); test('value',()=>{});";

#[test]
fn standalone_node_modules_are_ordered_and_require_no_package_install() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    fs::create_dir(root.join("tests"))?;
    fs::write(root.join("tests/amount.test.mjs"), ES)?;
    fs::write(root.join("test-cart.cjs"), JS)?;
    for i in 0..2 {
        if i == 1 {
            fs::write(root.join("package.json"), r#"{"type":"module"}"#)?;
        }
        let plan = detect_profile(root)?;
        assert_eq!(plan.project_kind, ProjectKind::FrontendNode);
        assert_eq!(plan.package_manager, None);
        assert_eq!(plan.commands.len(), 1);
        let cmd = &plan.commands[0];
        assert_eq!(cmd.kind, VerificationCheckKind::Test);
        assert!(cmd.required);
        assert_eq!(cmd.program, "node");
        assert_eq!(
            cmd.args,
            [
                "--test",
                "--test-reporter=tap",
                "test-cart.cjs",
                "tests/amount.test.mjs"
            ]
        );
        assert_eq!(
            select_minimal_profile(&plan, &["src/amount.js".into()])
                .commands
                .len(),
            1
        );
        assert!(select_minimal_profile(&plan, &["README.md".into()])
            .commands
            .is_empty());
    }
    fs::write(root.join("package.json"), r#"{"scripts":{"test":"other"}}"#)?;
    assert_eq!(detect_profile(root)?.commands[0].args, ["run", "test"]);
    fs::write(
        root.join("package.json"),
        r#"{"dependencies":{"thing":"1"}}"#,
    )?;
    assert!(detect_profile(root)?.commands.is_empty());
    Ok(())
}

#[test]
fn direct_registration_is_distinct_from_mentions_and_other_runners() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let path = tmp.path().join("case.test.js");
    for (src, detect) in [
        (ES, true),
        (JS, true),
        ("import check from 'node:test'; check('one',()=>{});", true),
        (
            "import * as specs from 'node:test'; specs.test('one',()=>{});",
            true,
        ),
        (
            "import {test as check} from 'node:test'; await check('one',()=>{});",
            true,
        ),
        (
            "const runner=require('node:test'); runner.it('one',()=>{});",
            true,
        ),
        (
            "const { test: check }=require('node:test'); check('unit',()=>{});",
            true,
        ),
        (
            "import { describe, it } from 'node:test'; describe('unit',()=>it('x',()=>{}));",
            true,
        ),
        ("import {test} from 'node:test'; test.todo('more');", true),
        ("import {test} from 'node:test';", false),
        (
            "import {test} from 'node:test'; if(false) test('x',()=>{});",
            false,
        ),
        ("import {test} from 'vitest'; test('x',()=>{});", false),
        (
            "// import {test} from 'node:test';\ntest('x',()=>{});",
            false,
        ),
        (
            "const src=\"require('node:test')\"; test('x',()=>{});",
            false,
        ),
        ("const {test}=custom('node:test'); test('x',()=>{});", false),
        ("const {test}=require('node:test'); test(() => {", false),
        (
            "import {test} from 'node:test'; unrelated('x',()=>{});",
            false,
        ),
        (
            "import {test} from 'node:test'; function helper(){test('x',()=>{});}",
            false,
        ),
        ("import {test} from 'node:test'; test('x',()=>{});", true),
    ] {
        fs::write(&path, src)?;
        let profile = detect_profile(tmp.path())?;
        assert_eq!(!profile.commands.is_empty(), detect, "{src}");
    }
    Ok(())
}

#[test]
fn mixed_or_ambiguous_layouts_are_not_passed_as_arguments() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    fs::write(root.join("good.test.js"), JS)?;
    for (file, source) in [
        ("other.test.cjs", "test('foreign',()=>{});"),
        ("other.spec.ts", ES),
        ("case with spaces.test.js", JS),
        ("-opt.test.js", JS),
        ("x;test.test.js", JS),
        ("foo..bar.test.js", JS),
    ] {
        fs::write(root.join(file), source)?;
        assert!(detect_profile(root)?.commands.is_empty(), "{file}");
        fs::remove_file(root.join(file))?;
    }
    fs::create_dir(root.join("test"))?;
    fs::create_dir(root.join("test/nested"))?;
    assert!(detect_profile(root)?.commands.is_empty());
    Ok(())
}

#[cfg(unix)]
#[test]
fn test_paths_cannot_follow_links() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let outside = tempfile::tempdir()?;
    let item = outside.path().join("case.test.mjs");
    fs::write(&item, ES)?;
    fs::write(tmp.path().join("good.test.cjs"), JS)?;
    let link = tmp.path().join("alias.test.mjs");
    std::os::unix::fs::symlink(&item, &link)?;
    assert!(detect_profile(tmp.path())?.commands.is_empty());
    fs::remove_file(link)?;
    std::os::unix::fs::symlink(outside.path(), tmp.path().join("tests"))?;
    assert!(detect_profile(tmp.path())?.commands.is_empty());
    Ok(())
}

struct Reply(String);

#[async_trait]
impl VerificationExecutor for Reply {
    async fn execute(&self, command: &VerificationCommand, _: u64) -> Result<CommandOutcome> {
        Ok(CommandOutcome {
            command: command.clone(),
            exit_code: Some(0),
            stdout: self.0.clone(),
            stderr: String::new(),
            cancelled: false,
            timed_out: false,
            duration_ms: 1,
        })
    }
}

#[tokio::test]
async fn tap_requires_a_consistent_nonempty_run_in_live_and_reconstructed_receipts() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    fs::write(tmp.path().join("count.test.cjs"), JS)?;
    let plan = detect_profile(tmp.path())?;
    let valid="TAP version 13\nok 1 - unit\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.5\n";
    for (trace, pass) in [
        (valid.to_string(), true),
        (valid.replace('\n', "\r\n"), true),
        (valid.replace("unit", "count.test.cjs"), false),
        (valid.replace("unit", "/somewhere/count.test.cjs"), false),
        (valid.replace("unit", r"C:\repo\count.test.cjs"), false),
        (valid.replace("unit", "discount.test.cjs"), true),
        (
            valid
                .replace("# pass 1", "# pass 0")
                .replace("# skipped 0", "# skipped 1"),
            false,
        ),
        (
            valid
                .replace("# pass 1", "# pass 0")
                .replace("# todo 0", "# todo 1"),
            false,
        ),
        (valid.replace("# fail 0", "# fail 1"), false),
        (valid.replace("1..1", "1..2"), false),
        (valid.replace("1..1", "ok 2 - two\n1..2"), false),
        (valid.replace("unit", ""), false),
        (valid.replace("TAP version 13\n", ""), false),
        (valid.replace("1.5", "NaN"), false),
        (valid.replace("1.5", "-3"), false),
        (valid.replace("1.5", ""), false),
        (
            valid.replace("ok 1 - unit", "not ok 1 - unit # TODO"),
            false,
        ),
        (valid.replace("ok 1 - unit", ""), false),
        (valid.replace("# tests 1", "# tests 0"), false),
        ("ok 1 - unit\n1..1\n".into(), false),
        ("".into(), false),
    ] {
        let proof = run_profile(&plan, &Reply(trace.clone()), 1).await;
        assert_eq!(proof.passed, pass, "{trace}");
        assert_eq!(proof.succeeded(), pass);
        if !pass {
            assert_eq!(
                proof.diagnostics[0].code.as_deref(),
                Some("node_test_no_coverage")
            );
        }
        let payload = serde_json::json!({"passed":true,"outcomes":[{
            "program":"node","kind":"test","args":plan.commands[0].args,"required":true,"exitCode":0,"stdout":trace
        }]});
        assert_eq!(
            verification_evidence_from_value(&payload)
                .unwrap()
                .succeeded(),
            pass
        );
    }
    Ok(())
}

#[test]
fn actual_node_test_runner_distinguishes_success_failure_empty_skips_and_todos() -> Result<()> {
    let Ok(check) = Command::new("node")
        .arg("--help")
        .env_remove("NODE_OPTIONS")
        .output()
    else {
        return Ok(());
    };
    if !check.status.success()
        || !String::from_utf8_lossy(&check.stdout).contains("--test-reporter")
    {
        return Ok(());
    }
    let tmp = tempfile::tempdir()?;
    let file = tmp.path().join("case.test.mjs");
    fs::write(&file, ES)?;
    let plan = detect_profile(tmp.path())?;
    let cmd = &plan.commands[0];
    for (src, exit_ok, passed) in [
        (ES, true, true),
        (
            "import {describe,it} from 'node:test';describe('s',()=>it('works',()=>{}));",
            true,
            true,
        ),
        (
            "import {test} from 'node:test';test.skip('later',()=>{});test('now',()=>{});",
            true,
            true,
        ),
        (
            "import {test} from 'node:test';test.todo('later',()=>{throw Error('later')});test('now',()=>{});",
            true,
            true,
        ),
        (
            "import {test} from 'node:test';test.skip('later',()=>{});",
            true,
            false,
        ),
        (
            "import {test} from 'node:test';test.todo('later');",
            true,
            false,
        ),
        (
            "import {test} from 'node:test';test('no',()=>{throw Error('broken')});",
            false,
            false,
        ),
        // Change on disk after discovery, just before verification.
        ("", true, false),
        ("import {test} from 'node:test';", true, false),
    ] {
        fs::write(&file, src)?;
        let run = Command::new(&cmd.program)
            .args(&cmd.args)
            .current_dir(tmp.path())
            .env_remove("NODE_OPTIONS")
            .output()?;
        assert_eq!(run.status.success(), exit_ok, "{src}");
        let outcome = CommandOutcome {
            command: cmd.clone(),
            exit_code: run.status.code(),
            stdout: String::from_utf8(run.stdout)?,
            stderr: String::from_utf8(run.stderr)?,
            cancelled: false,
            timed_out: false,
            duration_ms: 1,
        };
        assert_eq!(outcome.succeeded(), passed, "{src} {}", outcome.stdout);
    }
    Ok(())
}

#[tokio::test]
async fn a_long_tap_run_keeps_the_plan_and_does_not_turn_an_excerpt_into_a_pass() -> Result<()> {
    use worldbase_coding::verification::verification_stdout;
    let tmp = tempfile::tempdir()?;
    fs::write(tmp.path().join("calc.test.cjs"), JS)?;
    let plan = detect_profile(tmp.path())?;
    let trace = format!("TAP version 13\n# {}\nok 1 - 合计\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 0\n","🌱中文".repeat(10_000));
    for (full, pass) in [
        (trace.clone(), true),
        (trace.replace("合计", "calc.test.cjs"), false),
        (trace.replace("# tests 1", "# tests 2"), false),
        (trace.replace("1..1", "1..2"), false),
    ] {
        let proof = run_profile(&plan, &Reply(full), 1).await;
        assert_eq!(proof.succeeded(), pass);
        let outcome = &proof.outcomes[0];
        let compact = verification_stdout(outcome);
        assert!(compact.len() <= 4096);
        assert!(compact.contains("1..1") || !pass);
        let payload = serde_json::json!({"passed":true,"outcomes":[{
            "program":"node","kind":"test","args":plan.commands[0].args,"required":true,"exitCode":0,"stdout":compact
        }]});
        assert_eq!(
            verification_evidence_from_value(&payload)
                .unwrap()
                .succeeded(),
            pass
        );
    }
    Ok(())
}

#[tokio::test]
async fn thousands_of_labels_require_a_complete_valid_plan_even_if_the_middle_is_hidden(
) -> Result<()> {
    use worldbase_coding::verification::verification_stdout;
    let tmp = tempfile::tempdir()?;
    fs::write(tmp.path().join("calc.test.cjs"), JS)?;
    let profile = detect_profile(tmp.path())?;
    let cases = (1..=2400)
        .map(|i| format!("ok {i} - validate amount for account {i} 💳\n"))
        .collect::<String>();
    let raw = format!("TAP version 13\n{cases}1..2400\n# tests 2400\n# suites 0\n# pass 2400\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 50\n");
    for (log, ok) in [
        (raw.clone(), true),
        (raw.replace("ok 1800 -", "ok 1801 -"), false),
        (
            raw.replace("validate amount for account 1234 💳", "calc.test.cjs"),
            false,
        ),
        (raw.replace("ok 1300 -", "not ok 1300 -"), false),
        (raw.replace("1..2400", "1..2401"), false),
        (raw.replace("# fail 0", "# fail 1"), false),
        (
            raw.replace(
                "TAP version 13\n",
                &format!("TAP version 13\n# {}\n", "x".repeat(1024 * 1024)),
            ),
            false,
        ),
    ] {
        let proof = run_profile(&profile, &Reply(log), 1).await;
        assert_eq!(proof.succeeded(), ok);
        let out = &proof.outcomes[0];
        let receipt = verification_stdout(out);
        if ok {
            assert!(receipt.contains("ok 1800 -") && receipt.contains("ok 2400 -"));
        } else {
            assert!(receipt.len() <= 4096);
        }
        let value = serde_json::json!({"passed":true,"outcomes":[{
            "program":"node","kind":"test","args":profile.commands[0].args,
            "required":true,"exitCode":0,"stdout":receipt
        }]});
        assert_eq!(verification_evidence_from_value(&value)?.succeeded(), ok);
    }
    Ok(())
}

#[tokio::test]
async fn a_long_tap_failure_is_localized_after_the_preview_and_capped() -> Result<()> {
    use worldbase_coding::error_analyzer::normalize_outcome;
    use worldbase_coding::verification::verification_stdout;
    let tmp = tempfile::tempdir()?;
    fs::write(tmp.path().join("calc.test.cjs"), JS)?;
    let plan = detect_profile(tmp.path())?;
    let noise = format!("TAP version 13\n# {}\n", "长".repeat(30_000));
    let mut outcome = run_profile(&plan, &Reply(noise.clone()), 1)
        .await
        .outcomes
        .remove(0);
    outcome.exit_code = Some(1);
    assert!(normalize_outcome(&outcome)[0].raw.as_ref().unwrap().len() <= 4096);
    let blocks=(1..=100).map(|i|format!("not ok {i} - case {i}\n  ---\n  type: 'test'\n  location: 'test.cjs:{i}:5'\n  failureType: 'testCodeFailure'\n  error: 'bad value'\n  ...\n")).collect::<String>();
    outcome.stdout += &blocks;
    let diagnostics = normalize_outcome(&outcome);
    assert_eq!(diagnostics.len(), 32);
    assert_eq!(diagnostics[31].line, Some(32));
    assert!(verification_stdout(&outcome).len() <= 4096);
    outcome.command.program = "other".into();
    assert_eq!(verification_stdout(&outcome), outcome.stdout);
    Ok(())
}

#[tokio::test]
async fn node_file_failure_prefers_the_loader_excerpt_to_the_test_files_first_line() -> Result<()> {
    use worldbase_coding::error_analyzer::normalize_outcome;
    let tmp = tempfile::tempdir()?;
    fs::write(tmp.path().join("cart.test.mjs"), ES)?;
    let plan = detect_profile(tmp.path())?;
    let end="# Node.js v22.18.0\n# Subtest: cart.test.mjs\nnot ok 1 - cart.test.mjs\n  ---\n  type: 'test'\n  location: '/repo/cart.test.mjs:1:1'\n  failureType: 'testCodeFailure'\n  exitCode: 1\n  signal: ~\n  error: 'test failed'\n  code: 'ERR_TEST_FAILURE'\n  ...\n";
    let mut outcome = run_profile(&plan, &Reply(String::new()), 1)
        .await
        .outcomes
        .remove(0);
    outcome.exit_code = Some(1);
    let header="# file:///repo/rates.mjs:4\n# export const fee=;\n#                  ^\n# SyntaxError: Unexpected token ';'\n#     at compileSourceTextModule (node:internal/modules/esm/utils:346:16)\n";
    for (context,file,line,column,message) in [
        (header,"/repo/rates.mjs",Some(4),Some(18),"Unexpected token"),
        ("# TypeError: boom\n#     at fn (file:///repo/src/api.js:5:10)\n","/repo/src/api.js",Some(5),Some(10),"TypeError: boom"),
        ("# Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/tax.mjs' imported from /repo/cart.test.mjs\n","/repo/cart.test.mjs",None,None,"ERR_MODULE_NOT_FOUND"),
        ("# file:///repo/other.js:3\n# no marker\n# Error: irrelevant\n","/repo/cart.test.mjs",Some(1),Some(1),"test failed"),
    ]{
        outcome.stdout=format!("TAP version 13\n{context}{end}");
        let d=normalize_outcome(&outcome);
        assert_eq!(d.len(),1,"{d:?}");
        assert_eq!(d[0].code.as_deref(),Some("NODE_TEST_FAILURE"));
        assert_eq!(d[0].file.as_deref(),Some(std::path::Path::new(file)));
        assert_eq!((d[0].line,d[0].column),(line,column));
        assert!(d[0].message.contains(message),"{}",d[0].message);
    }
    for other in [
        end.replace("  exitCode: 1\n", ""),
        end.replace("Node.js v", "Other v"),
        end.replace("Subtest: cart", "Subtest: fake"),
        end.replace("1 - cart", "1 - unrelated"),
    ] {
        outcome.stdout = format!("TAP version 13\n{header}{other}");
        let d = normalize_outcome(&outcome);
        assert_eq!(d[0].line, Some(1), "{d:?}");
    }
    Ok(())
}
