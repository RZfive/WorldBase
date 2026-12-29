//! ProcessContainer starts executables directly. Avoid evaluating a .cmd or
//! .bat file, or round-tripping MCP arguments through cmd.exe. Recognise
//! installed Node package managers only by their standard on-disk layout.
use super::{executable, sensitive_path};
use anyhow::{bail, ensure, Context, Result};
use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};

pub(super) fn resolve(
    program: PathBuf,
    mut args: Vec<OsString>,
    cwd: &Path,
    read: &mut Vec<PathBuf>,
) -> Result<(PathBuf, Vec<OsString>)> {
    let Some(ext) = program.extension() else {
        return Ok((program, args));
    };
    if !ext.eq_ignore_ascii_case("cmd") && !ext.eq_ignore_ascii_case("bat") {
        return Ok((program, args));
    }
    let name = program
        .file_stem()
        .context("invalid Windows command name")?
        .to_ascii_lowercase();
    let entries: &[(&str, &str)] = match name.to_str() {
        Some("npm") => &[("npm", "bin/npm-cli.js")],
        Some("npx") => &[("npm", "bin/npx-cli.js")],
        Some("pnpm") => &[("pnpm", "bin/pnpm.cjs"), ("corepack", "dist/pnpm.js")],
        Some("pnpx") => &[("pnpm", "bin/pnpx.cjs"), ("corepack", "dist/pnpx.js")],
        Some("yarn") => &[("yarn", "bin/yarn.js"), ("corepack", "dist/yarn.js")],
        _ => bail!("unsupported sandboxed .cmd/.bat command; configure the executable directly"),
    };

    let dir = program
        .parent()
        .context("missing shim directory")?
        .canonicalize()?;
    ensure!(!sensitive_path(&dir), "protected command directory");
    let (package, script) = entries
        .iter()
        .map(|(package, entry)| {
            let package = dir.join("node_modules").join(package);
            let script = package.join(entry);
            (package, script)
        })
        .find(|(_, script)| script.is_file())
        .context(
            "Node package manager entry point missing; configure node.exe and its script directly",
        )?;
    // Never turn a package symlink or junction into an extra read grant.
    ensure!(
        package.canonicalize()? == package && script.canonicalize()? == script,
        "linked package manager entry point is unsupported"
    );
    let mut node = dir.join("node.exe");
    if !node.is_file() {
        node = executable(OsStr::new("node.exe"), cwd)?;
    }
    let node = node.canonicalize()?;
    ensure!(
        node.is_file()
            && !sensitive_path(&node)
            && node
                .file_name()
                .is_some_and(|f| f.eq_ignore_ascii_case("node.exe")),
        "expected a Node executable to launch this package manager"
    );
    read.push(node.clone());
    read.push(package);
    args.insert(0, script.into_os_string());
    Ok((node, args))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_installed_cli_without_interpreting_batch_files_or_arguments() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        let node = dir.join("node.exe");
        std::fs::write(&node, "").unwrap();
        let args = vec![OsString::from("a & b"), OsString::from("%TOKEN%")];
        for (shim, package, entry) in [
            ("npm.cmd", "npm", "bin/npm-cli.js"),
            ("NPX.CMD", "npm", "bin/npx-cli.js"),
            ("pnpm.bat", "pnpm", "bin/pnpm.cjs"),
            ("yarn.cmd", "corepack", "dist/yarn.js"),
        ] {
            let program = dir.join(shim);
            let package = dir.join("node_modules").join(package);
            let script = package.join(entry);
            std::fs::create_dir_all(script.parent().unwrap()).unwrap();
            std::fs::write(&script, "").unwrap();
            std::fs::write(&program, "unused").unwrap();
            let mut read = vec![];
            let (actual, argv) = resolve(program, args.clone(), &dir, &mut read).unwrap();
            assert_eq!(actual, node);
            assert_eq!(argv[0], script.as_os_str());
            assert_eq!(argv[1..], args);
            assert_eq!(read, [node.clone(), package]);
        }
    }

    #[test]
    fn refuses_unknown_missing_and_linked_batch_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        let mut read = vec![];
        for name in ["unknown.cmd", "unknown.BAT", "npm.cmd"] {
            assert!(resolve(dir.join(name), vec![], &dir, &mut read).is_err());
        }
        #[cfg(unix)]
        {
            let other = dir.join("other");
            std::fs::create_dir_all(other.join("bin")).unwrap();
            std::fs::write(other.join("bin/npm-cli.js"), "").unwrap();
            std::fs::write(dir.join("node.exe"), "").unwrap();
            std::fs::create_dir_all(dir.join("node_modules")).unwrap();
            std::os::unix::fs::symlink(&other, dir.join("node_modules/npm")).unwrap();
            assert!(resolve(dir.join("npm.cmd"), vec![], &dir, &mut read).is_err());
        }
        assert!(read.is_empty());
    }
}
