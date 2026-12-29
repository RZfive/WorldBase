use super::*;
use std::fmt::Write;

// In development the supervisor sits outside Electron.app. Its Node
// wrapper still loads @rpath/Electron Framework from the configured app.
// Only include the actual runtime, never its project or user profile.
pub(super) fn electron_runtime(binary: &Path, read: &mut Vec<PathBuf>) {
    let Some(bin) = binary.parent() else { return };
    let Some(contents) = bin.parent() else { return };
    if bin.file_name() != Some(OsStr::new("MacOS"))
        || contents.file_name() != Some(OsStr::new("Contents"))
        || contents.parent().and_then(Path::extension) != Some(OsStr::new("app"))
        || sensitive_path(contents)
    {
        return;
    }
    for member in ["Frameworks", "Info.plist"] {
        let path = contents.join(member);
        if path.canonicalize().is_ok_and(|resolved| resolved == path) {
            read.push(path);
        }
    }
}

// macOS /bin/ps is setuid and cannot be exec'd inside Seatbelt. Build
// drivers use a names-only listing to avoid competing with active compilers.
// Re-enter this binary under the *same* sandbox, with no setuid file, extra
// mach services, argument strings, or privileged host-side process runner.
pub(super) fn build_tools(
    tmp: &Path,
    dirs: &mut Vec<PathBuf>,
    read: &mut Vec<PathBuf>,
) -> Result<()> {
    let tools = tmp.join("build-tools");
    let helper = env::current_exe()?.canonicalize()?;
    std::fs::create_dir(&tools)?;
    std::os::unix::fs::symlink(&helper, tools.join("ps"))?;
    read.push(helper);
    dirs.insert(0, tools);
    Ok(())
}

pub(super) fn process_names() -> Result<i32> {
    use std::io::Write;
    let mut args = env::args_os().skip(1);
    ensure!(
        args.by_ref().eq(["-Aco", "comm="]),
        "only ps -Aco comm= is available for sandboxed builds"
    );
    let mut pids = vec![0i32; 65536];
    // SAFETY: libproc receives the allocated byte count for each buffer.
    let count = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(&pids[..]) as i32,
        )
    };
    ensure!(
        count > 0 && (count as usize) < pids.len(),
        "cannot enumerate build processes"
    );
    let mut out = std::io::stdout().lock();
    let mut visible = 0;
    for pid in &pids[..count as usize] {
        let mut name = [0u8; 256];
        let len = unsafe { libc::proc_name(*pid, name.as_mut_ptr().cast(), name.len() as u32) };
        if len > 0 && (len as usize) < name.len() {
            let name = &name[..len as usize];
            if !name.iter().any(u8::is_ascii_control) {
                out.write_all(name)?;
                out.write_all(b"\n")?;
                visible += 1;
            }
        }
    }
    ensure!(visible > 0, "cannot inspect build activity");
    Ok(0)
}

fn quote(path: &Path) -> Result<String> {
    let text = path.to_str().context("sandbox requires a Unicode path")?;
    ensure!(
        !text.chars().any(char::is_control),
        "control character in sandbox path"
    );
    Ok(format!(
        "\"{}\"",
        text.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

pub(super) fn launch(plan: &Plan) -> Result<Command> {
    // No wildcard mach lookup, HOME, shared temporary directory, arbitrary
    // sockets or user startup files. Child processes inherit Seatbelt.
    let mut policy = String::from(
        r#"(version 1)
(deny default)
(allow process-exec process-fork sysctl-read file-read-metadata)
(allow signal (target same-sandbox))
(allow mach-lookup (global-name "com.apple.system.notification_center") (global-name "com.apple.system.logger"))
(allow file-read-data (literal "/"))
(allow file-read*
    (subpath "/bin") (subpath "/sbin")
    (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/usr/libexec")
    (subpath "/System") (subpath "/Library/Developer") (subpath "/Applications/Xcode.app/Contents/Developer")
    (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld") (subpath "/private/var/select")
    (subpath "/private/etc/ssl") (literal "/private/etc/localtime") (literal "/private/etc/hosts") (literal "/private/etc/passwd")
    (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/lib") (subpath "/opt/homebrew/opt")
    (subpath "/usr/local/bin") (subpath "/usr/local/Cellar") (subpath "/usr/local/lib")
    (subpath "/dev/fd"))
(allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* file-ioctl (literal "/dev/tty"))
"#,
    );
    ensure!(plan.cwd.starts_with(&plan.root), "cwd escapes root");
    for path in &plan.read {
        writeln!(policy, "(allow file-read* (subpath {}))", quote(path)?)?;
    }
    for path in &plan.write {
        writeln!(
            policy,
            "(allow file-read* file-write* (subpath {}))",
            quote(path)?
        )?;
    }
    // macOS can be case insensitive. Cover new files too, not just paths
    // that existed when the command was authorized.
    policy.push_str(
        r##"
(deny file-write* (regex #"/[.]git(/|$)"))
(deny file-read* file-write* (regex #"/[.]env([.][^/]*)?(/|$)"))
"##,
    );
    if plan.profile.local() {
        // libc getpwuid()/getgrgid() are used by build and test tools.
        // Resolving an account name does not expose its home directory.
        policy.push_str(
            "(allow mach-lookup (global-name \"com.apple.system.opendirectoryd.libinfo\"))\n",
        );
        // Repository checks need the documented template, never a live
        // .env, its overrides, or files below a protected directory.
        writeln!(
            policy,
            r##"(allow file-read* (require-all (subpath {}) (regex #"/[.]env[.]example$")))"##,
            quote(&plan.root)?
        )?;
    }
    policy.push_str(r##"
(deny file-read* file-write*
    (regex #"/[.]env([.][^/]*)?/")
    (regex #"/([.](ssh|aws|gnupg|azure|docker|kube|codex|agents|npmrc|pypirc|netrc|git-credentials)|id_(rsa|ed25519|ecdsa)|credentials([.]json)?|secrets[.]json)(/|$)")
    (regex #"/[.]git/(config([.]worktree)?|hooks|credentials)(/|$)")
    (regex #"[.](pem|p12|pfx|key|kdbx)$"))
"##);
    // A newly created scratch directory contains only job-owned data.
    // Packages legitimately contain e.g. credentials/ source trees and
    // TLS test fixtures. Seatbelt checks symlinks at the resolved path.
    if plan.profile.local() {
        let tmp = Path::new(&plan.vars[OsStr::new("TMPDIR")]);
        writeln!(
            policy,
            "(allow file-read* file-write* (subpath {}))",
            quote(tmp)?
        )?;
        // Test servers and their clients may communicate over a private
        // Unix socket. No existing host socket or loopback port is opened.
        writeln!(
            policy,
            "(allow network-bind network-inbound network-outbound (subpath {}))",
            quote(tmp)?
        )?;
        // The Gradle lock manager listens for local lock notifications
        // even for offline builds. Keep outbound UDP and all TCP denied.
        let gradle = |s: &str| matches!(s.rsplit('/').next(), Some("gradle" | "gradlew"));
        if plan.profile.writable()
            && plan
                .vars
                .get(OsStr::new("GRADLE_USER_HOME"))
                .is_some_and(|p| Path::new(p) == tmp.join(".gradle"))
            && (plan.cwd.join("gradlew").is_file()
                || plan.program.to_str().is_some_and(gradle)
                || plan
                    .args
                    .iter()
                    .filter_map(|s| s.to_str())
                    .flat_map(shell_words)
                    .any(gradle))
        {
            policy.push_str("(allow network-bind (local udp \"localhost:*\"))\n");
            policy.push_str("(allow network-inbound (local udp \"localhost:*\"))\n");
        }
        for socket in &plan.sockets {
            writeln!(
                policy,
                "(allow network-outbound (literal {}))",
                quote(socket)?
            )?;
        }
        if let Some(cache) = &plan.cache {
            writeln!(
                policy,
                "(allow file-read* file-write* (subpath {}))",
                quote(cache)?
            )?;
        }
    }
    if let Some(port) = plan.proxy {
        if matches!(plan.profile, Profile::Install | Profile::Dependencies(_)) {
            // The .pem protection above must not hide the system's public
            // CA bundle from Cargo/libcurl. No user certificates or keys.
            policy.push_str("(allow file-read* (literal \"/private/etc/ssl/cert.pem\"))\n");
            // Go and Dart use SecTrust for certificate validation.
            policy.push_str("(allow mach-lookup (global-name \"com.apple.trustd\") (global-name \"com.apple.trustd.agent\"))\n");
        }
        writeln!(
            policy,
            "(allow network-outbound (remote tcp \"localhost:{port}\"))"
        )?;
    }
    if let Profile::Preview(port) = plan.profile {
        writeln!(
            policy,
            "(allow network-bind network-inbound (local tcp \"localhost:{port}\"))"
        )?;
    }
    let mut cmd = Command::new("/usr/bin/sandbox-exec");
    cmd.arg("-p")
        .arg(policy)
        .arg(&plan.program)
        .args(&plan.args);
    Ok(cmd)
}
