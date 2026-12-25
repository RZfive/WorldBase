use crate::model::{ProjectKind, VerificationCheckKind, VerificationCommand, VerificationProfile};
use anyhow::{Context, Result};
use std::fs;
use std::path::Path;

const MARKERS: [&str; 14] = [
    "pyproject.toml",
    "uv.lock",
    "poetry.lock",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "mypy.ini",
    ".mypy.ini",
    "ruff.toml",
    ".ruff.toml",
    ".flake8",
    "pytest.ini",
    "tox.ini",
    "conftest.py",
];

pub(crate) fn detect(root: &Path) -> Result<Option<VerificationProfile>> {
    let Some(marker) = MARKERS
        .iter()
        .copied()
        .find(|name| root.join(name).is_file())
    else {
        return Ok(None);
    };

    let pyproject = root.join("pyproject.toml");
    let pyproject_text = if pyproject.is_file() {
        Some(
            fs::read_to_string(&pyproject)
                .with_context(|| format!("read {}", pyproject.display()))?,
        )
    } else {
        None
    };
    let setup_cfg = readable(root.join("setup.cfg"))?;
    let tox_ini = readable(root.join("tox.ini"))?;
    let requirements = readable(root.join("requirements.txt"))?;
    let mypy_ini = first_file(root, &["mypy.ini", ".mypy.ini"])?;
    let ruff_toml = first_file(root, &["ruff.toml", ".ruff.toml"])?;

    let mypy_source = if pyproject_text
        .as_deref()
        .is_some_and(|text| text.contains("[tool.mypy"))
    {
        Some("[tool.mypy] configured in pyproject.toml")
    } else if let Some((name, _)) = &mypy_ini {
        Some(*name)
    } else if setup_cfg
        .as_deref()
        .is_some_and(|text| text.contains("[mypy]"))
    {
        Some("[mypy] configured in setup.cfg")
    } else {
        None
    };
    let ruff_source = if pyproject_text
        .as_deref()
        .is_some_and(|text| text.contains("[tool.ruff"))
    {
        Some("[tool.ruff] configured in pyproject.toml")
    } else if let Some((name, _)) = &ruff_toml {
        Some(*name)
    } else if setup_cfg
        .as_deref()
        .is_some_and(|text| text.contains("[ruff]"))
    {
        Some("[ruff] configured in setup.cfg")
    } else {
        None
    };
    let configured_mypy = mypy_source.is_some();
    let configured_ruff = ruff_source.is_some();

    let explicit_flake8_source = if root.join(".flake8").is_file() {
        Some(".flake8")
    } else if setup_cfg
        .as_deref()
        .is_some_and(|text| text.contains("[flake8]"))
    {
        Some("[flake8] configured in setup.cfg")
    } else if tox_ini
        .as_deref()
        .is_some_and(|text| text.contains("[flake8]"))
    {
        Some("[flake8] configured in tox.ini")
    } else if pyproject_text
        .as_deref()
        .is_some_and(|text| text.contains("[tool.flake8"))
    {
        Some("[tool.flake8] configured in pyproject.toml")
    } else {
        None
    };
    let flake8_declared = pyproject_text
        .as_deref()
        .is_some_and(|text| text.to_ascii_lowercase().contains("flake8"))
        || requirements
            .as_deref()
            .is_some_and(|text| text.to_ascii_lowercase().contains("flake8"));
    let flake8_source = explicit_flake8_source.or(flake8_declared.then_some("declared in project dependencies"));

    let pytest_source = if pyproject_text
        .as_deref()
        .is_some_and(|text| text.contains("[tool.pytest"))
    {
        Some("[tool.pytest] configured in pyproject.toml")
    } else {
        first_file(root, &["pytest.ini", "tox.ini", "conftest.py"])?.map(|(name, _)| name)
    };

    // uv has precedence over poetry when both lockfiles are present.
    let wrapper = if root.join("uv.lock").is_file() {
        Some(("uv", "uv.lock"))
    } else if root.join("poetry.lock").is_file() {
        Some(("poetry", "poetry.lock"))
    } else {
        None
    };
    let venv = venv_has_program(root);

    let mut commands = Vec::new();
    let pytest_args: &[&str] = if venv_program(root, "pytest").is_some() {
        &["-vv"]
    } else {
        &[]
    };
    commands.push(wrapped_command(
        root,
        wrapper,
        VerificationCheckKind::Test,
        "pytest",
        pytest_args,
        "Run pytest.",
    ));
    if configured_mypy {
        commands.push(wrapped_command(
            root,
            wrapper,
            VerificationCheckKind::Typecheck,
            "mypy",
            &["."],
            "Run mypy using the [tool.mypy] configuration.",
        ));
    }
    if configured_ruff {
        commands.push(wrapped_command(
            root,
            wrapper,
            VerificationCheckKind::Lint,
            "ruff",
            &["check", "."],
            "Run Ruff using the [tool.ruff] configuration.",
        ));
    }
    if flake8_source.is_some() {
        let target = pyproject_text
            .as_deref()
            .and_then(poetry_package_include)
            .map(|include| format!("{}/", include.trim_end_matches('/')))
            .unwrap_or_else(|| ".".to_string());
        let mut command = wrapped_command(
            root,
            wrapper,
            VerificationCheckKind::Lint,
            "flake8",
            &[target.as_str()],
            "Run flake8.",
        );
        // Explicit flake8 configuration is authoritative; a dependency-only
        // declaration stays advisory so a missing environment never turns
        // into a false verification failure.
        command.required = explicit_flake8_source.is_some();
        commands.push(command);
    }
    commands.push(wrapped_command(
        root,
        wrapper,
        VerificationCheckKind::Build,
        "python",
        &["-m", "compileall", "-q", "."],
        "Byte-compile the project as a syntax check.",
    ));

    let wrapper_source = wrapper
        .map(|(program, lockfile)| format!("{program} wrapper selected from {lockfile}"))
        .unwrap_or_else(|| "no uv/poetry lockfile wrapper".to_string());
    let venv_source = if venv {
        "executables resolved from .venv/bin when present"
    } else {
        "no .venv/bin executables found"
    };
    let mut configured_parts = Vec::new();
    if let Some(value) = mypy_source {
        configured_parts.push(value.to_string());
    }
    if let Some(value) = ruff_source {
        configured_parts.push(value.to_string());
    }
    if let Some(value) = flake8_source {
        configured_parts.push(format!("flake8 {value}"));
    }
    let configured = if configured_parts.is_empty() {
        "no optional mypy/ruff/flake8 configuration".to_string()
    } else {
        configured_parts.join("; ")
    };
    let pytest = pytest_source.unwrap_or("no pytest-specific configuration");
    Ok(Some(VerificationProfile {
        project_kind: ProjectKind::Python,
        package_manager: None,
        root: root.to_path_buf(),
        commands,
        source: format!(
            "Python project detected from {marker}; {wrapper_source}; {venv_source}; {configured}; pytest: {pytest}."
        ),
    }))
}

fn venv_program(root: &Path, program: &str) -> Option<String> {
    let candidates: &[&str] = match program {
        "python" => &["python", "python3"],
        other => &[other],
    };
    for directory in ["bin", "Scripts"] {
        for candidate in candidates {
            if root.join(".venv").join(directory).join(candidate).is_file() {
                return Some(format!(".venv/{directory}/{candidate}"));
            }
        }
    }
    None
}

fn venv_has_program(root: &Path) -> bool {
    ["pytest", "python", "python3", "mypy", "ruff", "flake8"]
        .iter()
        .any(|program| venv_program(root, program).is_some())
}

fn readable(path: std::path::PathBuf) -> Result<Option<String>> {
    if !path.is_file() {
        return Ok(None);
    }
    fs::read_to_string(&path)
        .map(Some)
        .with_context(|| format!("read {}", path.display()))
}

fn first_file(root: &Path, candidates: &[&'static str]) -> Result<Option<(&'static str, String)>> {
    for candidate in candidates {
        let text = readable(root.join(candidate))?;
        if let Some(text) = text {
            return Ok(Some((candidate, text)));
        }
    }
    Ok(None)
}

/// Extract Poetry's first `packages = [{ include = "..." }]` entry without
/// requiring a full TOML parser. Used to scope flake8 to the package directory.
fn poetry_package_include(pyproject: &str) -> Option<String> {
    let packages_index = pyproject.find("packages")?;
    let tail = &pyproject[packages_index..];
    let include_index = tail.find("include")?;
    let rest = tail[include_index + "include".len()..].trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let quote = rest.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let inner = &rest[quote.len_utf8()..];
    let end = inner.find(quote)?;
    let include = inner[..end].trim();
    (!include.is_empty()).then(|| include.to_string())
}

fn wrapped_command(
    root: &Path,
    wrapper: Option<(&'static str, &'static str)>,
    kind: VerificationCheckKind,
    program: &str,
    args: &[&str],
    description: &str,
) -> VerificationCommand {
    let (program, args) = if let Some(venv_program) = venv_program(root, program) {
        (
            venv_program,
            args.iter().map(|arg| (*arg).to_string()).collect(),
        )
    } else {
        match wrapper {
            Some((wrapper_program, _)) => {
                let mut wrapped_args = vec!["run".to_string(), program.to_string()];
                wrapped_args.extend(args.iter().map(|arg| (*arg).to_string()));
                (wrapper_program.to_string(), wrapped_args)
            }
            None => (
                program.to_string(),
                args.iter().map(|arg| (*arg).to_string()).collect(),
            ),
        }
    };
    VerificationCommand {
        kind,
        program,
        args,
        required: true,
        description: description.to_string(),
    }
}
