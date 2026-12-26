//! Narrow evidence checks for manual verification commands. This is not a
//! shell parser. It only decides when a successful status can count as a
//! check. It never launches commands or decides whether they are permitted.

/// A second command may have changed the file after the check. Preserve
/// a result only across simple status and output operations. A later real
/// check in the same && chain can establish fresh evidence.
pub(in super::super) fn preserves(segment: &str) -> bool {
    if segment.contains(['>', '<']) {
        return false;
    }
    matches!(
        segment.split_whitespace().next(),
        Some(
            "echo"
                | "printf"
                | "true"
                | "pwd"
                | "sleep"
                | "cat"
                | "ls"
                | "head"
                | "tail"
                | "wc"
                | "grep"
                | "test"
                | "["
        )
    )
}

fn script(arg: &str, python: bool) -> bool {
    let name = arg.rsplit('/').next().unwrap_or(arg);
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    if python && ext != "py"
        || !python && !matches!(ext, "js" | "mjs" | "cjs" | "ts" | "cts" | "mts")
    {
        return false;
    }
    // Inspect the entry point, never a parent directory, arbitrary argument
    // or output filename. Keep common standalone test and validation scripts.
    stem.split(['.', '-', '_']).any(|s| {
        matches!(
            s,
            "test"
                | "tests"
                | "spec"
                | "verify"
                | "validate"
                | "check"
                | "lint"
                | "build"
                | "typecheck"
        )
    })
}

/// For named package scripts, flags and arguments can identify a workspace
/// named "test" or direct output into a build directory. Neither is the
/// name of the script that actually ran. Keep direct tool execution (exec,
/// dlx and similar) on the normal runner detection path.
pub(in super::super) fn task<'a>(program: &str, args: &'a str) -> Option<&'a str> {
    if !matches!(program, "npm" | "pnpm" | "yarn" | "bun") {
        return None;
    }
    let mut words = args.split_whitespace().map(|w| w.trim_matches(['\'', '"']));
    let mut explicit = false;
    while let Some(word) = words.next() {
        match word {
            "--prefix" | "--workspace" | "--filter" | "--dir" | "--cwd" | "-c" | "-f" => {
                words.next()?;
            }
            "-w" if program == "npm" => {
                words.next()?;
            }
            "workspace" if program == "yarn" => {
                words.next()?;
            }
            "run" | "run-script" if !explicit => explicit = true,
            "exec" | "dlx" | "x" if !explicit => return None,
            "--" => return Some(""),
            flag if flag.starts_with('-') => continue,
            _ if explicit || matches!(word, "start" | "dev" | "serve") => return Some(word),
            _ => return None,
        }
    }
    Some("")
}

/// For interpreters the first script or -m module is decisive. Flags such
/// as unittest's -p and pytest's -p occur *after* that point and are not
/// requests for the interpreter to print an expression.
pub(in super::super) fn interpreter(program: &str, args: &str) -> bool {
    let python = program != "node";
    let mut words = args.split_whitespace().map(|w| w.trim_matches(['\'', '"']));
    while let Some(arg) = words.next() {
        if python {
            match arg {
                "-m" => {
                    return match words.next() {
                        Some(
                            "pytest" | "unittest" | "unittest.main" | "py_compile" | "compileall"
                            | "mypy" | "pylint" | "flake8" | "tox" | "nox",
                        ) => true,
                        Some("django") => words.next() == Some("test"),
                        Some("coverage") => {
                            words.next() == Some("run")
                                && words.next() == Some("-m")
                                && matches!(words.next(), Some("unittest" | "pytest"))
                        }
                        Some("ruff" | "pip") => words.next() == Some("check"),
                        Some("black" | "isort") => {
                            words.any(|w| matches!(w, "--check" | "--check-only"))
                        }
                        _ => false,
                    }
                }
                "-b" | "-bb" | "-e" | "-i" | "-o" | "-oo" | "-s" | "-u" | "-q" | "-x" | "-v"
                | "-w" => {
                    // The agent lowercases the input for marker matching.
                    // Both -W and -X take one additional option.
                    if matches!(arg, "-w" | "-x") && words.next().is_none() {
                        return false;
                    }
                    continue;
                }
                "--" => return words.next().is_some_and(|entry| script(entry, true)),
                _ if arg.starts_with('-') => return false,
                _ if arg.rsplit('/').next() == Some("manage.py") => {
                    return words.next() == Some("test")
                }
                _ => return script(arg, true),
            }
        } else {
            match arg {
                "--test" => return true,
                "--check" | "-c" => return words.next().is_some_and(|w| !w.starts_with('-')),
                "--enable-source-maps"
                | "--no-warnings"
                | "--trace-warnings"
                | "--experimental-strip-types" => continue,
                "--import" | "--require" | "-r" if words.next().is_some() => continue,
                "--" => return words.next().is_some_and(|entry| script(entry, false)),
                _ if arg.starts_with('-') => return false,
                _ => return script(arg, false),
            }
        }
    }
    false
}
