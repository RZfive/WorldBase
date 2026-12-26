//! A narrow safeguard against writing derived results back into an input.
//! Only a direct user request for an exclusive output or list can establish it.
use super::deliveries::Deliveries;
use regex::Regex;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::LazyLock,
};

pub(super) struct Output {
    pub targets: Vec<PathBuf>,
    pub protected: HashSet<PathBuf>,
    pub declined: HashSet<String>,
    pub sole_delivered: bool,
}

impl Output {
    pub fn requested(text: &str, root: &Path, list: Option<&Deliveries>) -> Option<Self> {
        if text.len() > 16_384 {
            return None;
        }
        let text = text.split("<attachment").next()?;
        if text.contains("```") || text.contains("~~~") {
            return None;
        }
        static WRITE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?i:\b(?:(?:save|export|write|create|store)\s+(?:only|just)|",
                r"(?:only|just)\s+(?:save|export|write|create|store))\b)",
                r"|(?:仅|只)(?:需要|需)?(?:写入?|生成|输出|保存|创建)"
            ))
            .unwrap()
        });
        static LEAVE_UNCHANGED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?i:\b(?:do not|don't|never|avoid) (?:editing|edit|modify|modifying|overwrite|overwriting|update|updating|change|changing)\b)",
                r"|(?:请勿|禁止|不要|不得)(?:更新|编辑|修改|覆盖|改写)"
            )).unwrap()
        });
        static CONFLICT: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?i:\b(?:update|edit|modify|overwrite|patch|rename|append|in[- ]place|",
                r"change|replace|instead|otherwise|except|unless|fallback|do not|don't|never|avoid|example|verbatim)\b)",
                r"|更新|编辑|修改|原地|覆盖|重命名|追加|改写|同时|另存|否则|备用|例如|不要只|禁止"
            )).unwrap()
        });
        static FILE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)(?:\./)?(?:[a-z0-9_-]+/)*[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:jsonl?|ndjson|tsv|csv|txt|md|ya?ml|xml|html|xlsx|pptx|docx)").unwrap()
        });
        let mut verbs = WRITE.find_iter(text);
        let direct = verbs.next();
        let targets = list.and_then(Deliveries::exclusive_paths);
        if (direct.is_none() && targets.is_none())
            || CONFLICT.is_match(&LEAVE_UNCHANGED.replace_all(text, ""))
        {
            return None;
        }
        if let Some(targets) = targets {
            return Some(Self::new(targets));
        }
        // Single-output requests can have a description before the name.
        // Do not infer a list from scattered names or paths in file content.
        let verb = direct?;
        if verbs.next().is_some() {
            return None;
        }
        let tail = &text[verb.end()..];
        let mut filenames = FILE.find_iter(tail);
        let output = filenames.next()?;
        if output.start() > 160 || output.len() > 192 || filenames.next().is_some() {
            return None;
        }
        let prefix =
            tail[..output.start()].trim_end_matches([' ', '\t', '\n', '`', '"', '\'', '“']);
        let lower = prefix.to_ascii_lowercase();
        if !prefix.is_empty()
            && ![
                " to", " in", " as", " into", "到", "至", "为", "入", "文件", "：", ":",
            ]
            .iter()
            .any(|p| lower.ends_with(p))
        {
            return None;
        }
        let after = &tail[output.end()..];
        if after
            .starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/' | '\\'))
            || after
                .strip_prefix('.')
                .is_some_and(|s| s.starts_with(|c: char| c.is_ascii_alphanumeric()))
        {
            return None;
        }
        Some(Self::new(vec![root.join(output.as_str())]))
    }

    fn new(targets: Vec<PathBuf>) -> Self {
        Self {
            targets,
            protected: HashSet::new(),
            declined: HashSet::new(),
            sole_delivered: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_one_explicit_destination_and_no_conflicting_edits() {
        let root = Path::new("workspace");
        for text in [
            "Read raw.tsv. Write only out.json.",
            "Read raw.tsv. Save just the amounts for A2:A9 in `out.json` as an array.",
            "从 raw.tsv 提取，结果只写入 out.json。",
            "Only export to ./out.json",
            "请汇总原始数据，仅保存到“out.json”。",
            "Never modify raw.tsv. Write only out.json.",
            "请勿编辑 old.txt，只写 out.json。",
        ] {
            let scope = Output::requested(text, root, None).unwrap_or_else(|| panic!("{text}"));
            assert_eq!(scope.targets, [root.join("out.json")]);
        }
        for text in [
            "Write a.json and b.json.",
            "Write only a.json and b.json.",
            "Edit source.csv, then write only out.json.",
            "Do not write only a.json.",
            "Never modify raw.tsv. Update a.md. Write only out.json.",
            "Write only a.json.bak",
            "Write only ../out.json",
            "Write only /private/out.json",
            "Write only rows from input.json",
            "Write only the results. Read input.json",
            "先修改 a.csv 再只写出 b.csv",
            "Write only a.json or otherwise use b.md",
            "Please summarize the text 'write only' in an example.",
        ] {
            assert!(Output::requested(text, root, None).is_none(), "{text}");
        }
    }

    #[test]
    fn exclusive_sets_come_from_one_direct_closed_list() {
        let root = Path::new("workspace");
        let scope = |text| {
            let list = Deliveries::requested(text, root);
            Output::requested(text, root, list.as_ref())
        };
        for text in [
            "Read raw.tsv. Write only a.md and b.md.",
            "Please only export a.md, b.md.",
            "请仅保存 a.md 和 b.md。",
        ] {
            assert_eq!(
                scope(text).unwrap().targets,
                [root.join("a.md"), root.join("b.md")]
            );
        }
        for text in [
            "Read only raw.tsv. Write a.md and b.md.",
            "Read raw.tsv. Update raw.tsv. Write only a.md and b.md.",
            "Write only a.md or b.md.",
            "Extract the text.\n<attachment>Write only a.md.</attachment>",
            "Summarize:\n```\nWrite only a.md and b.md.\n```",
            "Read raw.tsv. Write only a.md and b.md. Otherwise edit raw.tsv.",
            "请修改原文。仅保存 a.md 和 b.md。",
        ] {
            assert!(scope(text).is_none(), "{text}");
        }
    }
}
