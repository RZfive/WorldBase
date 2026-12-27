//! Correlate a Go panic with its first project frame. Ordinary Go
//! diagnostics have a colon and message after the line number. Stack
//! positions instead have an optional offset and need a trusted root.
use crate::model::{Diagnostic, DiagnosticSeverity};
use std::borrow::Cow;
use std::collections::BTreeSet;
use std::path::{Component, Path};

fn running(line: &str) -> bool {
    let Some((id, state)) = line
        .strip_prefix("goroutine ")
        .and_then(|s| s.strip_suffix("]:"))
        .and_then(|s| s.split_once(" ["))
    else {
        return false;
    };
    id.parse::<u64>().is_ok() && state.split(',').next() == Some("running")
}

fn frame<'a>(root: &Path, location: &'a str) -> Option<(&'a Path, u32)> {
    let (path, rest) = location.strip_prefix('\t')?.rsplit_once(':')?;
    let line = match rest.split_once(" +0x") {
        Some((line, offset))
            if !offset.is_empty() && offset.bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            line
        }
        Some(_) => return None,
        None => rest,
    };
    let line = line.parse::<u32>().ok().filter(|n| *n > 0)?;
    let path = Path::new(path).strip_prefix(root).ok()?;
    if path.as_os_str().len() > 768
        || path.extension()? != "go"
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(name) if name != "vendor"))
    {
        return None;
    }
    Some((path, line))
}

pub(super) fn scan<'a>(root: &Path, output: &'a str) -> (Vec<Diagnostic>, Cow<'a, str>) {
    if !root.is_absolute() {
        return (vec![], Cow::Borrowed(output));
    }
    let mut result = Vec::new();
    let mut seen = BTreeSet::new();
    let mut lines = output.split_inclusive('\n').scan(0usize, |offset, raw| {
        let start = *offset;
        *offset += raw.len();
        Some((start, *offset, raw.trim_end_matches(['\n', '\r'])))
    });
    let mut filtered = String::new();
    let mut kept_from = 0;
    let mut details = None;
    while let Some((start, end, header)) = lines.next() {
        let Some(reason) = header.strip_prefix("panic: ") else {
            if header.trim_start().starts_with("--- FAIL: ") {
                details = Some(end);
            } else if !header.is_empty() && !header.starts_with([' ', '\t']) {
                details = None;
            }
            continue;
        };
        let pending = details.take();

        // Other goroutines may be blocked in unrelated code. Only follow
        // the running stack immediately associated with the panic.
        let Some((_, _, thread)) = lines.by_ref().take(8).find(|(_, _, s)| {
            !s.is_empty() && !s.starts_with("[signal ") && !s.trim_start().starts_with("panic: ")
        }) else {
            break;
        };
        if !running(thread) {
            continue;
        }
        for _ in 0..128 {
            let Some((_, _, function)) = lines.next() else {
                break;
            };
            if function.starts_with("created by ")
                || !function.contains('(')
                || !function.ends_with(')')
            {
                break;
            }
            let Some((_, _, position)) = lines.next().filter(|(_, _, s)| s.starts_with('\t'))
            else {
                break;
            };
            let Some((path, line)) = frame(root, position) else {
                continue;
            };
            // Go renders t.Log and t.Error with identical prefixes. When
            // the stack establishes a crash location, keep this test's
            // indented details in the original log but don't promote them
            // to errors. Other failures retain their own details.
            if let Some(from) = pending.filter(|from| *from < start) {
                filtered.push_str(&output[kept_from..from]);
                kept_from = start;
            }
            if seen.insert((path, line)) {
                let reason = reason.chars().take(280).collect::<String>();
                result.push(Diagnostic {
                    severity: DiagnosticSeverity::Error,
                    message: format!("Go test panic: {reason}"),
                    code: Some("GOTEST".into()),
                    file: Some(path.to_owned()),
                    line: Some(line),
                    column: None,
                    confidence: super::STRUCTURED_CONFIDENCE,
                    raw: None,
                });
            }
            break;
        }
        if result.len() == 16 {
            break;
        }
    }
    if kept_from == 0 {
        (result, Cow::Borrowed(output))
    } else {
        filtered.push_str(&output[kept_from..]);
        (result, Cow::Owned(filtered))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn diagnostics(root: &Path, output: &str) -> Vec<Diagnostic> {
        scan(root, output).0
    }

    #[test]
    fn a_panic_does_not_promote_its_log_lines_or_hide_a_different_failure() {
        let root = std::env::temp_dir().join("project");
        let first = "--- FAIL: TestA (0.01s)\r\n    a_test.go:7: want 2\r\n";
        let second = "--- FAIL: TestB (0.01s)\r\n";
        let noise = "    b_test.go:2: unrelated log\r\n";
        let crash = stack(&root, "worker.go:15");
        let report = format!("{first}{second}{noise}{crash}");
        let (panics, ordinary) = scan(&root, &report);
        assert_eq!(panics.len(), 1);
        assert_eq!(panics[0].line, Some(15));
        assert_eq!(ordinary, format!("{first}{second}{crash}"));
        // No confirmed project stack means there is no basis for filtering.
        let other = root.with_file_name("outside");
        assert_eq!(scan(&other, &report).1, report);
    }

    #[test]
    fn two_panicking_modules_filter_only_their_own_diagnostics() {
        let root = std::env::temp_dir().join("project");
        let part = |line| {
            let crash = stack(&root, &format!("src.go:{line}"));
            format!("--- FAIL: TestX (0.00s)\n    log_test.go:4: text\n{crash}FAIL\n")
        };
        let report = part(7) + &part(8);
        let (panics, clean) = scan(&root, &report);
        assert_eq!(panics.len(), 2);
        assert!(!clean.contains("log_test.go"));
        assert_eq!(clean.matches("--- FAIL: TestX").count(), 2);
        assert_eq!(clean.matches("panic: index").count(), 2);
    }

    fn stack(root: &Path, file: &str) -> String {
        format!(
            "panic: index out of range [recovered, repanicked]\n[signal SIGSEGV]\n\ngoroutine 8 [running]:\ntesting.tRunner.func1()\n\t/usr/lib/go/src/testing/testing.go:3 +0xa\npanic(...)\n\t/go/src/runtime/panic.go:5 +0x12\nexample.inner(...)\n\t{}/{file}\nexample.outer()\n\t{}/outer_test.go:3 +0x10\n",
            root.display(), root.display(),
        )
    }

    #[test]
    fn picks_the_innermost_project_frame_including_inlined_calls() {
        let root = std::env::temp_dir().join("Go project");
        for suffix in ["worker space/main.go:27", "worker space/main.go:27 +0xfB"] {
            let report = stack(&root, suffix).replace('\n', "\r\n");
            let got = diagnostics(&root, &report);
            assert_eq!(got.len(), 1);
            assert_eq!(
                got[0].file.as_deref(),
                Some(Path::new("worker space/main.go"))
            );
            assert_eq!(got[0].line, Some(27));
            assert_eq!(got[0].code.as_deref(), Some("GOTEST"));
            assert!(got[0].message.contains("index out of range"));
        }
    }

    #[test]
    fn rejects_lookalikes_waiting_threads_and_without_a_known_project_root() {
        let root = std::env::temp_dir().join("project");
        let report = stack(&root, "src/file.go:37");
        assert!(diagnostics(&root, &report.replace("running", "chan receive")).is_empty());
        assert!(diagnostics(&root, &report.replace("panic: ", "log: ")).is_empty());
        assert!(
            diagnostics(&root, &report.replace("example.inner(...)", "created by x")).is_empty()
        );
        assert!(
            diagnostics(&root, &stack(&root.with_file_name("project2"), "file.go:2")).is_empty()
        );
        assert!(diagnostics(Path::new(""), &report).is_empty());
    }

    #[test]
    fn ignores_unusable_or_external_positions_and_falls_back_to_the_caller() {
        let root = std::env::temp_dir().join("project");
        for file in [
            "../other.go:7",
            "src/vendor/dep.go:5",
            "src/x.go:0",
            "src/x.go:7 +0xnothex",
            "src/x.go:7: text",
        ] {
            let result = diagnostics(&root, &stack(&root, file));
            assert_eq!(result.len(), 1);
            assert_eq!(result[0].file.as_deref(), Some(Path::new("outer_test.go")));
            assert_eq!(result[0].line, Some(3));
        }
    }

    #[test]
    fn deduplicates_sites_and_limits_independent_panics() {
        let root = std::env::temp_dir().join("project");
        let text = (1..=24)
            .map(|n| stack(&root, &format!("f.go:{n}")).repeat(2))
            .collect::<String>();
        let got = diagnostics(&root, &text);
        assert_eq!(got.len(), 16);
        assert_eq!(got.last().unwrap().line, Some(16));
    }
}
