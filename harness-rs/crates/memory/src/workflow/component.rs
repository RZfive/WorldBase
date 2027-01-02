//! A monorepo can have separate ways to repair its desktop, mobile and
//! server code. Only name a component when the requester actually named
//! one. Do not infer the component from a shell path or a dependency name.
use super::{Entry, LazyLock, Regex, WorkCheck, SEPARATOR};

struct Family {
    name: &'static str,
    signals: Regex,
    checks: &'static [WorkCheck],
}

static FAMILIES: LazyLock<Vec<Family>> = LazyLock::new(|| {
    use WorkCheck::*;
    [
        ("Rust",r"(?i-u:\b(?:rust|cargo)\b|\.rs\b)",&[CargoTest,CargoCheck,CargoBuild,Clippy][..]),
        ("Flutter",r"(?i-u:\b(?:flutter|dart)\b|\.dart\b)",&[FlutterTest,DartAnalyze]),
        ("前端",r"前端|(?i-u:\b(?:electron|vue|react|typescript|javascript|frontend|pnpm|npm)\b|\.(?:tsx?|jsx?|vue)\b)",&[NodeTest,PnpmTest,NpmTest,YarnTest,BunTest,PnpmBuild,NpmBuild,PnpmTypecheck,NpmTypecheck,PnpmLint,NpmLint]),
        ("Python",r"(?i-u:\b(?:python3?|pytest)\b|\.py\b)",&[Pytest]),
        ("Go",r"Go语言|(?i-u:\b(?:golang|go test|go build)\b|\.go\b)",&[GoTest]),
    ].into_iter().map(|(name,pat,checks)| Family{name,signals:Regex::new(pat).unwrap(),checks}).collect()
});

// Mixed requests are useful work, but not independent confirmations
// of either component's routine. A single side may have been checked.
pub(crate) fn requested<'a>(
    messages: impl IntoIterator<Item = &'a str>,
) -> Result<Option<&'static str>, ()> {
    let mut selected = None;
    for text in messages {
        for family in FAMILIES.iter().filter(|f| f.signals.is_match(text)) {
            if selected.is_some_and(|name| name != family.name) {
                return Err(());
            }
            selected = Some(family.name);
        }
    }
    Ok(selected)
}

pub(crate) fn split(subject: &str) -> (Option<&'static str>, &str) {
    for family in FAMILIES.iter() {
        if let Some(tail) = subject
            .get(family.name.len()..)
            .filter(|_| subject[..family.name.len()].eq_ignore_ascii_case(family.name))
        {
            if matches!(
                tail,
                "发布"
                    | "代码评审"
                    | "修复"
                    | "重构"
                    | "构建"
                    | "测试"
                    | "代码修改"
                    | super::OPTIMIZE
                    | super::IMPLEMENT
            ) {
                return (Some(family.name), tail);
            }
        }
    }
    (None, subject)
}

pub(super) fn compatible(component: Option<&str>, summary: &str) -> bool {
    let Some(component) = component else {
        return true;
    };
    !FAMILIES.iter().any(|f| {
        f.name != component
            && summary
                .split(SEPARATOR)
                .any(|step| f.checks.iter().any(|c| c.label() == step))
    })
}

pub(super) fn applies(e: &Entry, label: &str, query: &str, resume: bool) -> bool {
    let Ok(want) = requested([query]) else {
        return false;
    };
    let (saved, kind) = split(label);
    if saved.is_some() && saved != want && !(resume && want.is_none()) {
        return false;
    }
    if !compatible(want, &e.summary) {
        return false;
    }
    if resume {
        return super::task(query).is_none_or(|t| t == kind);
    }
    if matches!(super::task(query), Some(super::OPTIMIZE | super::IMPLEMENT)) {
        return super::engineering(query) == Some(kind);
    }
    if matches!(super::task(query), Some("修复" | "重构")) && matches!(kind, "构建" | "测试")
    {
        // "Fix it and run tests" primarily asks for a fix. A generic test
        // routine, possibly with a different verifier, should not outrank it.
        // A direct question about both procedures can still request both.
        static ASK: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)(?:测试|构建)(?:的)?(?:流程|步骤|工作流)|\b(?:test|testing|build) (?:workflow|steps|process|procedure)\b").unwrap()
        });
        if !ASK.is_match(query) {
            return false;
        }
    }
    super::topic_matches(kind, query)
}
