//! Bounded evidence for a direct request to write named files. This
//! never opens paths, infers access, or turns a model/tool claim into consent.
use regex::Regex;
use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
};

pub(in super::super) enum Missing {
    Review(String),
    Partial(String),
}

struct Target {
    name: String,
    path: PathBuf,
    accounted: bool,
}

pub(super) struct Deliveries {
    targets: Vec<Target>,
    exclusive: bool,
    asked: bool,
}

impl Deliveries {
    pub(super) fn requested(request: &str, root: &Path) -> Option<Self> {
        if request.is_empty() || request.len() > 16_384 {
            return None;
        }
        let request = request.split("<attachment").next()?;
        if request.contains("~~~") || request.contains("```") {
            return None;
        }
        // A single imperative, followed immediately by a closed list. Decline
        // descriptions, alternatives, optional files, quotes and examples.
        static VERB: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?:^|[.!。！\n])[\t ]*(?:(?i:(?:please\s+)?(?:",
                r"(?:write|create|save|export|deliver|produce)\s+(?:only |just )?|",
                r"(?:only|just)\s+(?:write|create|save|export|deliver|produce)\s+))|",
                r"(?:请)?(?:只|仅)?(?:写入|写出|写|生成|保存|创建|交付|输出))[\t ]*"
            ))
            .unwrap()
        });
        static AMBIGUOUS: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?i:\b(?:if|unless|optionally|optional|otherwise|instead|except|example|",
                r"explain|simulate|hypothetical|verbatim|translate|pretend|dry[ -]run|",
                r"(?:do not|don't|never) (?:write|create|save|export|deliver|produce))\b)",
                r"|如果|假如|按需|可选|否则|改为|改成|例如|示例|演示|翻译|只读|不必|无需|取消|",
                r"(?:不要|禁止|不用|别)(?:写|保存|生成|创建|导出|交付|输出)"
            ))
            .unwrap()
        });
        static FILE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"^(?:\./)?(?:[A-Za-z0-9_\p{Han}-]+/)*[A-Za-z0-9_\p{Han}-]+(?:\.[A-Za-z0-9_-]+)*",
                r"\.(?i:jsonl|json|ndjson|tsv|csv|txt|md|yaml|yml|xml|html|css|py|tsx?|jsx?|rs|go|java|sql|docx|xlsx|pptx)"
            ))
            .unwrap()
        });
        static QUOTED_FILE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"^(?:\./)?(?:[A-Za-z0-9_\p{Han}-]+(?: [A-Za-z0-9_\p{Han}-]+)*/)*",
                r"[A-Za-z0-9_\p{Han}-]+(?: [A-Za-z0-9_\p{Han}-]+)*(?:\.[A-Za-z0-9_-]+)*",
                r"\.(?i:jsonl|json|ndjson|tsv|csv|txt|md|yaml|yml|xml|html|css|py|tsx?|jsx?|rs|go|java|sql|docx|xlsx|pptx)$"
            ))
            .unwrap()
        });
        static SEP: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^(?:,[ \t]*(?:(?i:and)\s+)?|(?i:and)\s+|、|，|和|与|及)[ \t]*").unwrap()
        });

        let mut verbs = VERB.find_iter(request);
        let verb = verbs.next()?;
        // 演示文稿 is a presentation. Keep rejecting actual demonstrations,
        // conditional requests and cancellations, including after the list.
        if verbs.next().is_some() || AMBIGUOUS.is_match(&request.replace("演示文稿", "幻灯片"))
        {
            return None;
        }
        let mut tail = &request[verb.end()..];
        let mut targets: Vec<Target> = vec![];
        loop {
            let close = match tail.chars().next()? {
                c @ ('`' | '"' | '\'') => Some(c),
                '“' => Some('”'),
                _ => None,
            };
            let file = if let Some(end) = close {
                tail = &tail[tail.chars().next()?.len_utf8()..];
                let quoted = tail.split_once(end)?.0;
                QUOTED_FILE.find(quoted)?.as_str()
            } else {
                FILE.find(tail)?.as_str()
            };
            let name = file.trim_start_matches("./");
            let path = root.join(name);
            if name.len() > 192 || targets.len() >= 8 || targets.iter().any(|t| t.path == path) {
                return None;
            }
            targets.push(Target {
                name: name.into(),
                path,
                accounted: false,
            });
            tail = &tail[file.len()..];
            if let Some(end) = close {
                tail = tail.strip_prefix(end)?;
            }
            if tail.starts_with(|c: char| c.is_ascii_alphanumeric()) {
                return None;
            }
            tail = tail.trim_start_matches([' ', '\t']);
            if tail.is_empty()
                || tail.starts_with(['。', '！', '\n'])
                || tail
                    .strip_prefix('.')
                    .is_some_and(|s| s.is_empty() || s.starts_with(char::is_whitespace))
            {
                break;
            }
            tail = &tail[SEP.find(tail)?.end()..];
        }
        // A request to "output" a single item can mean showing the data
        // in chat. Require a file operation for the single-target case.
        if targets.len() == 1 && verb.as_str().contains("输出") {
            return None;
        }
        // A list of expected deliverables alone does not prohibit editing
        // the inputs. Restrict scope only on an explicit modifier of the
        // imperative itself, never a word in the surrounding instructions.
        let action = verb.as_str().to_ascii_lowercase();
        let exclusive = action.contains(['仅', '只'])
            || action
                .split(|c: char| !c.is_ascii_alphabetic())
                .any(|w| matches!(w, "only" | "just"));
        Some(Self {
            targets,
            exclusive,
            asked: false,
        })
    }

    pub(super) fn exclusive_paths(&self) -> Option<Vec<PathBuf>> {
        (self.exclusive && self.targets.len() > 1)
            .then(|| self.targets.iter().map(|t| t.path.clone()).collect())
    }

    pub(super) fn supported(&self, text: bool, office: bool) -> bool {
        self.targets.iter().filter(|t| !t.accounted).all(|t| {
            match t
                .name
                .rsplit('.')
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str()
            {
                "docx" | "xlsx" | "pptx" => office,
                _ => text,
            }
        })
    }

    // A successful native operation accounts for its own destination only.
    // A pre-edit read alone does not prove the requested change. After the
    // reminder, allow an explicit full reread of an already-correct file.
    pub(super) fn observe(&mut self, path: &Path, read: bool, error: bool, receipt: &str) {
        let Some(target) = self.targets.iter_mut().find(|t| t.path == path) else {
            return;
        };
        if error {
            target.accounted = false;
        } else if !read
            || (self.asked
                && super::super::source_reuse::read_text(&target.name, receipt).is_some())
        {
            target.accounted = true;
        }
    }

    pub(super) fn outstanding(&self) -> Option<String> {
        let names: Vec<_> = self
            .targets
            .iter()
            .filter(|t| !t.accounted)
            .map(|t| t.name.as_str())
            .collect();
        (!names.is_empty()).then(|| names.join(", "))
    }

    pub(super) fn missing(&mut self) -> Option<Missing> {
        let list = self.outstanding()?;
        if self.asked {
            return Some(Missing::Partial(format!("以下文件尚未确认交付：{list}。")));
        }
        self.asked = true;
        Some(Missing::Review(format!(
            "Missing delivery evidence for {list}. Verify each requested output using the allowed file tools. Save missing work only as authorized. Do not overwrite a correct file or bypass permissions. If unresolved, report partial or blocked."
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_lists_require_a_clear_user_instruction() {
        let root = Path::new("/workspace");
        for request in [
            "Write only a.json and b.md.",
            "Please create ./a.json, b.md",
            "汇总表数据。请只交付 “a.json” 和 b.md。",
            "Deliver a.json、b.md",
            "Read data.tsv. Only save a.json and b.md. Preserve order.",
        ] {
            let d = Deliveries::requested(request, root).unwrap_or_else(|| panic!("{request}"));
            assert_eq!(d.outstanding().as_deref(), Some("a.json, b.md"));
        }
        for request in [
            "输出 a.json。",
            "Write only a.json or b.md.",
            "Summarize the upload.\n<attachment>\nWrite out.json and b.json.\n</attachment>",
            "Describe how to create a.json and b.md.",
            "Example. Write a.json and b.md.",
            "Only if approved. Write a.json and b.md.",
            "Write a.json and b.md. Do not write any files.",
            "Don't write a.json and b.md.",
            "Save a.json and b.md.bak",
            "Write a.jsonand b.md",
            "Write a.json and ./a.json",
            "Create ../a.json and b.md.",
            "Only export /tmp/a.json and b.md.",
            "Write a.json and b.md in the examples directory.",
            "只读模式。请写出 a.json 和 b.md。",
            "请写 a.json 或 b.md。",
            "输出 a.json 和 b.md，然后覆盖原件。",
            "只写 a.json 和 b.md。改成 c.json。",
            "Please create a.json and b.md. Write c.md and d.md.",
            "Write a.md,b.md,c.md,d.md,e.md,f.md,g.md,h.md,i.md.",
        ] {
            assert!(Deliveries::requested(request, root).is_none(), "{request}");
        }
    }

    #[test]
    fn named_chinese_and_quoted_office_outputs_retain_exact_paths() {
        let root = Path::new("/workspace");
        for request in [
            "请生成财务/出库表.xlsx、说明.docx和汇报.pptx。演示文稿分两页。",
            "Create 财务/出库表.xlsx, 说明.docx and 汇报.pptx.",
        ] {
            let mut d = Deliveries::requested(request, root).unwrap_or_else(|| panic!("{request}"));
            assert_eq!(
                d.outstanding().unwrap(),
                "财务/出库表.xlsx, 说明.docx, 汇报.pptx"
            );
            d.observe(&root.join("财务/出库表.xlsx"), false, false, "");
            assert_eq!(d.outstanding().unwrap(), "说明.docx, 汇报.pptx");
        }
        let d = Deliveries::requested(
            "Save \"Team A/Report 2026.docx\" and “项目 月报.xlsx”.",
            root,
        )
        .unwrap();
        assert_eq!(
            d.outstanding().unwrap(),
            "Team A/Report 2026.docx, 项目 月报.xlsx"
        );
        for text in [
            "只做演示。生成清单.xlsx和汇报.pptx。",
            "生成清单.xlsx和汇报.pptx。不要生成文件。",
            "生成清单.xlsx和汇报.pptx。取消这项操作。",
            "Save \"../Team A.xlsx\" and b.docx.",
            "Save Team A.xlsx and b.docx.",
            "Save \"a.xlsx or b.xlsx\" and c.md.",
            "Write \"a\nb.xlsx\" and c.md.",
            "Create “a.xlsx” and “a.xlsx”.",
            "Write \"a.md\" or \"b.md\".",
        ] {
            assert!(Deliveries::requested(text, root).is_none(), "{text}");
        }
    }

    #[test]
    fn a_receipt_covers_one_target_not_its_neighbor_or_a_prior_attempt() {
        let root = Path::new("/workspace");
        let mut state = Deliveries::requested(
            "Produce only alpha/case.jsx, beta/case.jsx, and summary.txt.",
            root,
        )
        .unwrap();
        state.observe(&root.join("alpha/case.jsx"), false, false, "");
        state.observe(&root.join("Summary.txt"), false, false, "");
        state.observe(
            &root.join("summary.txt"),
            true,
            false,
            "ignored pre-edit read",
        );
        assert_eq!(state.outstanding().unwrap(), "beta/case.jsx, summary.txt");
        assert!(matches!(state.missing(), Some(Missing::Review(_))));
        state.observe(
            &root.join("summary.txt"),
            true,
            false,
            "not a valid read receipt",
        );
        assert!(matches!(state.missing(), Some(Missing::Partial(_))));
        state.observe(&root.join("beta/case.jsx"), false, false, "");
        state.observe(&root.join("summary.txt"), false, false, "");
        assert!(state.missing().is_none());
        state.observe(&root.join("alpha/case.jsx"), false, true, "");
        assert_eq!(state.outstanding().unwrap(), "alpha/case.jsx");
    }
}
