//! Supplement standard root Gradle test output with fresh JUnit XML counts.
//! Missing, stale, mixed or malformed reports are inconclusive. Never copy
//! names, captured output, exception text or XML content into the receipt.
use roxmltree::{Document, ParsingOptions};
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::SystemTime;

#[derive(Default, Debug, PartialEq, Eq)]
pub(super) struct Counts {
    tests: usize,
    skipped: usize,
    failures: usize,
    errors: usize,
}

fn suite(xml: &str) -> Option<Counts> {
    let doc = Document::parse_with_options(
        xml,
        ParsingOptions {
            allow_dtd: false,
            nodes_limit: 40_000,
        },
    )
    .ok()?;
    let root = doc.root_element();
    if !root.has_tag_name("testsuite") {
        return None;
    }
    let mut counts = Counts::default();
    for case in root.children().filter(|n| n.is_element()) {
        if !case.has_tag_name("testcase") {
            if case.has_tag_name("testsuite") {
                return None;
            }
            continue;
        }
        counts.tests += 1;
        let mut marked = false;
        for child in case.children().filter(|n| n.is_element()) {
            let slot = match child.tag_name().name() {
                "skipped" => &mut counts.skipped,
                "failure" => &mut counts.failures,
                "error" => &mut counts.errors,
                _ => continue,
            };
            if marked {
                return None;
            }
            marked = true;
            *slot += 1;
        }
    }
    for (key, actual) in [
        ("tests", counts.tests),
        ("skipped", counts.skipped),
        ("failures", counts.failures),
        ("errors", counts.errors),
    ] {
        if root.attribute(key)?.parse::<usize>().ok()? != actual {
            return None;
        }
    }
    Some(counts)
}

pub(super) fn read(root: &Path, started: SystemTime) -> Option<Counts> {
    let mut dir = root.canonicalize().ok()?;
    for name in ["build", "test-results", "test"] {
        dir.push(name);
        if !dir.symlink_metadata().ok()?.is_dir() || dir.canonicalize().ok()? != dir {
            return None;
        }
    }
    let mut total = Counts::default();
    let mut left = 4 * 1024 * 1024_u64;
    let mut files = 0;
    for (i, item) in fs::read_dir(&dir).ok()?.enumerate() {
        if i >= 256 {
            return None;
        }
        let path = item.ok()?.path();
        let name = path.file_name()?.to_str()?;
        if !name.starts_with("TEST-") || !name.ends_with(".xml") {
            continue;
        }
        files += 1;
        if files > 64
            || !path.symlink_metadata().ok()?.is_file()
            || path.canonicalize().ok()? != path
        {
            return None;
        }
        let mut open = fs::OpenOptions::new();
        open.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = open.open(path).ok()?;
        let stat = file.metadata().ok()?;
        if !stat.is_file() || stat.modified().ok()? < started || stat.len() > 1024 * 1024 {
            return None;
        }
        left = left.checked_sub(stat.len())?;
        let mut xml = String::new();
        (&file).take(stat.len() + 1).read_to_string(&mut xml).ok()?;
        if xml.len() as u64 != stat.len()
            || file.metadata().ok()?.modified().ok()? != stat.modified().ok()?
        {
            return None;
        }
        let c = suite(&xml)?;
        total.tests += c.tests;
        total.skipped += c.skipped;
        total.failures += c.failures;
        total.errors += c.errors;
    }
    (files > 0).then_some(total)
}

impl Counts {
    pub(super) fn attach(self, report: &mut Value, index: usize) {
        let Self {
            tests,
            skipped,
            failures,
            errors,
        } = self;
        let task = &mut report["outcomes"][index];
        task["junit"] = json!({
            "tests": tests, "skipped": skipped, "failures": failures, "errors": errors
        });
        let (code, message) = if failures + errors > 0 {
            ("gradle_test_failed", "The current Gradle JUnit reports contain failures or errors. Inspect the failures before reporting success.")
        } else if tests == skipped {
            ("gradle_test_no_coverage", "No test ran in the current Gradle JUnit reports. Check disabled tests and test selection. Do not claim that the suite passed.")
        } else {
            return;
        };
        task["passed"] = json!(false);
        report["passed"] = json!(false);
        if let Some(items) = report["diagnostics"].as_array_mut() {
            items.insert(
                0,
                json!({"severity":"error","code":code,"message":message,"confidence":0.95}),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    const SKIP: &str = r#"<testsuite tests="1" skipped="1" errors="0" failures="0"><testcase name="ignored"><skipped/></testcase></testsuite>"#;
    const OK: &str = r#"<testsuite tests="1" skipped="0" errors="0" failures="0"><testcase name="pass"/></testsuite>"#;

    fn fixture() -> (tempfile::TempDir, std::path::PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("build/test-results/test");
        fs::create_dir_all(&dir).unwrap();
        (root, dir)
    }

    fn report() -> Value {
        json!({"passed":true,"outcomes":[{"passed":true,"exitCode":0}],"diagnostics":[]})
    }

    #[test]
    fn only_fresh_complete_reports_affect_the_verdict() {
        let (root, dir) = fixture();
        assert!(read(root.path(), UNIX_EPOCH).is_none());
        fs::write(dir.join("TEST-A.xml"), SKIP).unwrap();
        let future = SystemTime::now() + Duration::from_secs(120);
        assert!(read(root.path(), future).is_none());
        let mut skipped = report();
        read(root.path(), UNIX_EPOCH)
            .unwrap()
            .attach(&mut skipped, 0);
        assert_eq!(skipped["passed"], false);
        assert_eq!(skipped["outcomes"][0]["passed"], false);
        assert_eq!(skipped["outcomes"][0]["exitCode"], 0);
        assert_eq!(skipped["diagnostics"][0]["code"], "gradle_test_no_coverage");
        fs::write(dir.join("TEST-B.xml"), OK).unwrap();
        let mut mixed = report();
        read(root.path(), UNIX_EPOCH).unwrap().attach(&mut mixed, 0);
        assert_eq!(mixed["passed"], true);
        assert_eq!(mixed["outcomes"][0]["junit"]["tests"], 2);
        assert_eq!(mixed["outcomes"][0]["junit"]["skipped"], 1);
        fs::write(dir.join("TEST-C.xml"), "unfinished").unwrap();
        assert!(read(root.path(), UNIX_EPOCH).is_none());
    }

    #[test]
    fn missing_or_inconsistent_xml_is_inconclusive() {
        for xml in [
            SKIP.replace("<skipped/>", ""),
            SKIP.replace("skipped=\"1\"", "skipped=\"0\""),
            SKIP.replace("<skipped/>", "<skipped/><error/>"),
            SKIP.replace("tests=\"1\"", "tests=\"9223372036854775807\""),
            format!("<!DOCTYPE foo [<!ENTITY label 'skip'>]>{SKIP}"),
        ] {
            assert!(suite(&xml).is_none());
        }
        let (root, dir) = fixture();
        fs::write(dir.join("TEST-Large.xml"), "x".repeat(1024 * 1024 + 1)).unwrap();
        assert!(read(root.path(), UNIX_EPOCH).is_none());
    }

    #[test]
    fn xml_failures_are_rejected_without_copying_output_or_names() {
        let xml = r#"<testsuite tests="1" skipped="0" errors="0" failures="1">
        <testcase name="private-name"><failure message="private-error"/></testcase>
        <system-out>private-output</system-out></testsuite>"#;
        let mut r = report();
        suite(xml).unwrap().attach(&mut r, 0);
        assert_eq!(r["passed"], false);
        assert_eq!(r["diagnostics"][0]["code"], "gradle_test_failed");
        assert!(!r.to_string().contains("private-"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_linked_directories_and_linked_suite_files() {
        use std::os::unix::fs::symlink;
        let (root, dir) = fixture();
        let outside = tempfile::tempdir().unwrap();
        let file = outside.path().join("TEST-A.xml");
        fs::write(&file, SKIP).unwrap();
        symlink(file, dir.join("TEST-B.xml")).unwrap();
        assert!(read(root.path(), UNIX_EPOCH).is_none());
        let second = tempfile::tempdir().unwrap();
        symlink(root.path().join("build"), second.path().join("build")).unwrap();
        assert!(read(second.path(), UNIX_EPOCH).is_none());
    }
}
