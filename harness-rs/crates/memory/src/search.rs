//! Lexical recall over the original memory records. FTS is one candidate
//! source, not a gate: unicode61 does not split unspaced Chinese, so bounded
//! CJK n-grams also search literal substrings. Ranking happens before LIMIT.

mod identity;
mod ranking;
use super::Store;
use anyhow::Result;
pub use identity::IdentityQuery;
use rusqlite::params_from_iter;
use std::collections::HashSet;
use worldbase_protocol::types::{WorkspaceMemoryEntry, WorkspaceMemorySearchOptions};

const MAX_QUERY_CHARS: usize = 512;
const MAX_TERMS: usize = 32;
// Legacy sources can contain unrelated private text. Match their fact fields
// only, including in FTS. The local settings catalog can search raw evidence.
const LEGACY_EVIDENCE: &str = r#"(e.memory_type = 'user_trait' OR
    (e.memory_type = 'knowledge' AND instr(e.tags_json, '"knowledge"') > 0
    AND instr(e.tags_json, '"insight"') > 0))"#;

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x2fa1f)
}

fn search_terms(query: &str) -> Vec<String> {
    // Remove question scaffolding rather than requiring it to occur verbatim
    // in a saved fact ("我喜欢吃什么" -> "喜欢吃"). This is lexical recall,
    // not a claim that arbitrary paraphrases can work without embeddings.
    let mut text: String = query.to_lowercase().chars().take(MAX_QUERY_CHARS).collect();
    for word in [
        // Strip requests before the single pronoun. Leaving just "帮" from
        // "帮我汇总进展" used to recall every rule containing "帮我".
        "麻烦帮我",
        "请帮我",
        "麻烦你",
        "请你",
        "帮我",
        "给我",
        "替我",
        "为我",
        "以后",
        "今后",
        "每次",
        "一下",
        "请问",
        "你还记得",
        "还记得",
        "记不记得",
        "什么",
        "哪些",
        "多少",
        "用户",
        "我的",
        "我",
        "吗",
        "呢",
        "呀",
    ] {
        text = text.replace(word, " ");
    }
    let mut terms = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |term: String| {
        if !term.is_empty() && terms.len() < MAX_TERMS && seen.insert(term.clone()) {
            terms.push(term);
        }
    };
    let mut run = String::new();
    let flush = |run: &mut String, add: &mut dyn FnMut(String)| {
        if run.is_empty() {
            return;
        }
        if run.chars().all(is_cjk) {
            let chars: Vec<char> = run.chars().collect();
            if chars.len() <= 16 {
                add(run.clone());
            }
            for pair in chars.windows(2) {
                add(pair.iter().collect());
            }
        } else if !matches!(
            run.as_str(),
            "what"
                | "which"
                | "do"
                | "does"
                | "did"
                | "i"
                | "my"
                | "me"
                | "you"
                | "the"
                | "a"
                | "is"
                | "are"
                | "remember"
                | "and"
                | "or"
                | "of"
                | "for"
                | "from"
                | "to"
                | "your"
                | "we"
                | "our"
                | "an"
                | "in"
                | "on"
                | "with"
                | "by"
                | "as"
                | "at"
                | "that"
                | "this"
                | "when"
                | "where"
                | "why"
                | "how"
                | "who"
                | "was"
                | "were"
                | "it"
                | "have"
                | "had"
                | "has"
                | "would"
                | "could"
                | "can"
                | "should"
                | "be"
                | "please"
                | "help"
                | "tell"
                | "about"
                | "some"
                | "there"
                | "any"
                | "s"
                | "t"
                | "ve"
                | "m"
                | "am"
                | "been"
                | "get"
                | "give"
                | "their"
                | "they"
                | "her"
                | "his"
                | "he"
                | "she"
                | "him"
                | "them"
                | "than"
                | "then"
                | "many"
                | "much"
                | "different"
                | "total"
                | "times"
                | "all"
                | "likely"
                | "will"
                | "may"
                | "might"
                | "being"
                | "during"
                | "after"
                | "before"
                | "between"
                | "into"
                | "ago"
                | "past"
                | "last"
                | "first"
                | "recently"
                | "currently"
                | "mentioned"
        ) {
            add(run.clone());
        }
        run.clear();
    };
    for c in text.chars() {
        if c.is_alphanumeric() || c == '_' {
            if run
                .chars()
                .next()
                .is_some_and(|first| is_cjk(first) != is_cjk(c))
            {
                flush(&mut run, &mut add);
            }
            run.push(c);
        } else {
            flush(&mut run, &mut add);
        }
    }
    flush(&mut run, &mut add);
    terms
}

pub fn is_personal_memory_query(query: &str) -> bool {
    let query = query.to_lowercase();
    (query.contains('我')
        || query.contains("用户")
        || query.contains(" my ")
        || query.starts_with("my ")
        || query.contains(" i ")
        || query.chars().count() <= 12)
        && [
            "喜欢",
            "爱吃",
            "偏好",
            "习惯",
            "口味",
            "记得",
            "like",
            "prefer",
            "favorite",
            "favourite",
        ]
        .iter()
        .any(|word| query.contains(word))
}

// Short follow-ups often share no literal words with the saved rule. These
// terms expand retrieval only, never decide to save a rule or start a task.
fn work_topic_terms(query: &str) -> Option<&'static [&'static str]> {
    const TOPICS: &[&[&str]] = &[
        &[
            "发版",
            "发个版",
            "发一版",
            "发布新版本",
            "发布版本",
            "版本发布",
            "打包上线",
            "准备上线",
            "上线检查",
            "更新版本号",
            "发布流程",
            "cut a release",
            "ship a release",
            "release checklist",
            "new release",
        ],
        &[
            "交付物",
            "交付时",
            "交付前",
            "准备交付",
            "最终交付",
            "整理交付",
            "提交成果",
            "验收清单",
            "交付清单",
            "交付要求",
            "交接单",
            "handover checklist",
            "deliverables",
        ],
        &[
            "周报",
            "本周进展",
            "本周进度",
            "本周总结",
            "每周汇报",
            "weekly report",
            "weekly update",
        ],
        &[
            "日报",
            "今日进展",
            "今天的进度",
            "每日汇报",
            "daily report",
            "daily update",
        ],
        &[
            "汇报",
            "汇总进展",
            "汇总进度",
            "进度报告",
            "工作总结",
            "进展报告",
            "status report",
        ],
    ];
    let text = query.to_ascii_lowercase();
    TOPICS
        .iter()
        .copied()
        .find(|topic| topic.iter().any(|term| text.contains(term)))
}

/// Design §12 M1: lightweight intent categories for direct user-profile
/// reads. Each category pairs question-side signals with fact-side terms
/// matched against tags/title/summary of user-scope records. This is a
/// bounded rule fallback, not a complete profile model; queries that match no
/// category keep using the mixed lexical/vector recall and `memory_search`.
pub fn personal_profile_category_terms(query: &str) -> Option<&'static [&'static str]> {
    const CATEGORIES: &[(&[&str], &[&str])] = &[
        // Diet, drinks, taste and allergies.
        (
            &[
                "饮食",
                "口味",
                "忌口",
                "过敏",
                "食物",
                "吃啥",
                "吃什么",
                "喝什么",
                "爱吃",
                "喜欢吃的",
                "喜欢喝",
                "点菜",
                "点餐",
                "做饭",
                "推荐晚餐",
                "推荐早餐",
                "推荐午餐",
                "推荐菜",
                "推荐餐厅",
                "dietary",
                "for dinner",
                "for lunch",
                "allergic",
                "food preferences",
            ],
            &[
                "饮食",
                "口味",
                "忌口",
                "过敏",
                "喜欢吃",
                "爱吃",
                "喜欢喝",
                "爱喝",
                "习惯吃",
                "习惯喝",
                "不吃",
                "不喝",
                "不能吃",
                "不喜欢吃",
                "不喜欢喝",
                "讨厌吃",
                "讨厌喝",
                "diet",
                "food",
                "allerg",
                "vegetarian",
                "vegan",
            ],
        ),
        (
            &["怎么称呼我", "我叫什么", "叫我什么", "my name", "call me"],
            &["希望被称为", "称呼", "姓名", "name"],
        ),
        // Preferred conversation language.
        (
            &["语言", "中文", "英文", "chinese", "english"],
            &["中文", "英文", "语言"],
        ),
        // Reply style and communication habits.
        (
            &[
                "沟通", "回复", "说话", "语气", "啰嗦", "话多", "简洁", "详细", "展开", "风格",
            ],
            &["沟通", "回复", "语气", "简洁", "详细", "啰嗦", "风格"],
        ),
        // Planning / execution workflow preferences.
        (
            &[
                "先方案",
                "先规划",
                "工作流",
                "流程",
                "怎么开工",
                "怎么开始",
                "写代码",
                "改代码",
                "实现功能",
            ],
            &["先方案", "先规划", "先看方案", "流程", "工作流"],
        ),
        (
            &[
                "对账",
                "核对开销",
                "汇总费用",
                "做预算",
                "报销",
                "财务报表",
                "统计收入",
            ],
            &["金额保留", "单价保留", "对账单使用", "报表使用"],
        ),
        // Daily schedule.
        (
            &["作息", "睡觉", "起床", "熬夜", "早起", "几点起", "几点睡"],
            &[
                "作息", "睡觉", "起床", "熬夜", "早起", "早上", "晚上", "凌晨",
            ],
        ),
    ];
    if let Some(terms) = work_topic_terms(query) {
        return Some(terms);
    }
    let query = query.to_lowercase();
    CATEGORIES
        .iter()
        .find(|(signals, _)| signals.iter().any(|signal| query.contains(signal)))
        .map(|(_, terms)| *terms)
}

impl Store {
    /// Catalog search (including entries which are not eligible for recall).
    pub fn search_workspace_memories(
        &self,
        options: &WorkspaceMemorySearchOptions,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        self.search_workspace_memories_inner(options, false, &IdentityQuery::default())
    }

    /// Chat and tools must apply lifecycle gates, not just the catalog filters.
    pub fn recall_workspace_memories(
        &self,
        options: &WorkspaceMemorySearchOptions,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        if options.scopes.is_empty() {
            return Ok(Vec::new());
        }
        let limit = options.limit.unwrap_or(20).clamp(1, 50_000);
        let query: String = options
            .query
            .as_deref()
            .unwrap_or("")
            .trim()
            .chars()
            .take(MAX_QUERY_CHARS)
            .collect();
        // Extract identifiers from the full query, before the lexical limit
        // can split an address or omit the contact at the end of a message.
        let identity = IdentityQuery::new(options.query.as_deref().unwrap_or(""));
        if identity.blocked() {
            return Ok(Vec::new());
        }
        let mut candidates = options.clone();
        candidates.limit = Some(if identity.local_only() {
            50_000
        } else {
            limit.max(128)
        });
        let mut hits: Vec<_> = self
            .search_workspace_memories_inner(&candidates, true, &identity)?
            .into_iter()
            .filter_map(super::ingest::for_recall)
            .filter(|entry| identity.matches(entry))
            .collect();
        if !query.is_empty() {
            ranking::rerank(self, &mut hits, &query, identity.local_only())?;
        }
        hits.truncate(limit as usize);
        Ok(hits)
    }

    fn search_workspace_memories_inner(
        &self,
        options: &WorkspaceMemorySearchOptions,
        recall: bool,
        identity: &IdentityQuery,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        let limit = options.limit.unwrap_or(20).clamp(1, 50_000);
        let query: String = options
            .query
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_lowercase()
            .chars()
            .take(MAX_QUERY_CHARS)
            .collect();
        let mut values: Vec<String> = Vec::new();
        let mut bind = |value: String| {
            values.push(value);
            format!("?{}", values.len())
        };
        let mut filters = Vec::new();
        if !options.scopes.is_empty() {
            let scopes: Vec<_> = options
                .scopes
                .iter()
                .filter(|scope| {
                    !scope.scope_type.trim().is_empty() && !scope.scope_id.trim().is_empty()
                })
                .map(|scope| {
                    format!(
                        "(e.scope_type = {} AND e.scope_id = {})",
                        bind(scope.scope_type.trim().into()),
                        bind(scope.scope_id.trim().into())
                    )
                })
                .collect();
            // An invalid explicit scope must never widen access to all rows.
            if scopes.is_empty() {
                return Ok(Vec::new());
            }
            filters.push(format!("({})", scopes.join(" OR ")));
        }
        if !options.memory_types.is_empty() {
            let types: Vec<_> = options
                .memory_types
                .iter()
                .map(|kind| kind.trim())
                .filter(|kind| !kind.is_empty())
                .map(|kind| bind(kind.into()))
                .collect();
            if types.is_empty() {
                return Ok(Vec::new());
            }
            filters.push(format!("e.memory_type IN ({})", types.join(", ")));
        }
        if recall {
            filters.push("COALESCE(e.status, 'active') = 'active'".into());
            filters.push(format!(
                "(e.expires_at IS NULL OR julianday(e.expires_at) > julianday({}))",
                bind(super::vector::now_iso())
            ));
        }
        let terms = search_terms(&query);
        let mut rank = Vec::new();
        let mut matches = Vec::new();
        let mut fts_filter = None;
        if identity.local_only() {
            filters.push(identity.prefilter(&mut bind));
        } else if !query.is_empty() {
            let mut needles = vec![(query.clone(), 2)];
            needles.extend(
                terms
                    .iter()
                    .filter(|term| **term != query)
                    .cloned()
                    .map(|term| (term, 1)),
            );
            for (needle, bonus) in needles {
                let parameter = bind(needle);
                for (column, weight, evidence) in [
                    ("e.title", 3, false),
                    ("e.summary", 5, false),
                    ("COALESCE(e.details, '')", 1, true),
                    ("e.tags_json", 2, false),
                    ("COALESCE(e.source_text, '')", 1, true),
                ] {
                    let mut hit = format!("instr(lower({column}), {parameter}) > 0");
                    if recall && evidence {
                        hit = format!("(NOT {LEGACY_EVIDENCE} AND {hit})");
                    }
                    rank.push(format!(
                        "CASE WHEN {hit} THEN {} ELSE 0 END",
                        weight * bonus
                    ));
                    matches.push(hit);
                }
            }
            if !terms.is_empty() {
                let expression = terms
                    .iter()
                    .map(|term| {
                        let root = ranking::stem(term);
                        if recall
                            && root.len() >= 3
                            && root.bytes().all(|b| b.is_ascii_alphabetic())
                        {
                            format!("\"{root}\"*")
                        } else {
                            format!("\"{}\"", term.replace('"', "\"\""))
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" OR ");
                // MATCH takes the actual FTS table name, not its SQL alias.
                let fts_hit = format!(
                    "e.id IN (SELECT id FROM memory_entries_fts WHERE memory_entries_fts MATCH {})",
                    bind(expression)
                );
                fts_filter = Some(if recall {
                    format!("(NOT {LEGACY_EVIDENCE} AND {fts_hit})")
                } else {
                    fts_hit
                });
            }
        }
        let fetch = |use_fts: bool| -> Result<Vec<WorkspaceMemoryEntry>> {
            let mut clauses = filters.clone();
            let mut candidates = matches.clone();
            if use_fts {
                candidates.extend(fts_filter.clone());
            }
            if !candidates.is_empty() {
                clauses.push(format!("({})", candidates.join(" OR ")));
            }
            let score = if rank.is_empty() {
                "0".into()
            } else {
                rank.join(" + ")
            };
            let mut sql = format!("SELECT e.*, ({score}) AS relevance FROM memory_entries e");
            if !clauses.is_empty() {
                sql.push_str(&format!(" WHERE {}", clauses.join(" AND ")));
            }
            // Direct user facts should not lose to an agent's summary of a
            // previous failed recall, even if that summary quotes the question.
            let user_priority = if is_personal_memory_query(&query) {
                "(e.scope_type = 'user') DESC, "
            } else {
                ""
            };
            sql.push_str(&format!(" ORDER BY {user_priority}relevance DESC, e.pinned DESC, MIN(e.evidence_count, 5) DESC, e.importance DESC, e.confidence DESC, COALESCE(e.last_used_at, e.updated_at) DESC, e.id LIMIT {limit}"));
            let conn = self.memory_conn.lock().unwrap();
            let mut stmt = conn.prepare(&sql)?;
            let count = if !use_fts && fts_filter.is_some() {
                values.len() - 1
            } else {
                values.len()
            };
            let rows = stmt.query_map(
                params_from_iter(values[..count].iter()),
                Self::row_to_workspace_memory,
            )?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        };
        match fetch(true) {
            Ok(entries) => Ok(entries),
            Err(error) if fts_filter.is_some() => {
                tracing::warn!(%error, "memory FTS unavailable; using literal term recall");
                fetch(false)
            }
            Err(error) => Err(error),
        }
    }

    /// Design §12 M1: dedicated user-fact channel for prompt building.
    ///
    /// Reads only the exact user scopes authorized for the current run, with
    /// lifecycle filters (active, not expired) and a hard limit, so personal
    /// facts do not have to compete with agent/project volume inside the
    /// mixed recall window. `category_terms` are OR-matched against
    /// tags/title/summary/source_text (category direct read); `pinned_only`
    /// selects the small resident slot. Both `user_trait` and user-scope
    /// `knowledge` participate; source differences stay on the record and
    /// must not be presented as verified user quotes.
    pub fn recall_user_scope_facts(
        &self,
        scopes: &[worldbase_protocol::types::MemorySearchScopeEntry],
        category_terms: &[&str],
        pinned_only: bool,
        limit: u32,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        self.read_user_facts(scopes, category_terms, pinned_only, false, limit)
    }

    /// Small resident slot for explicitly pinned project notes and directly
    /// stated project conventions. Never fan out across a shared channel,
    /// ambiguous scope, contact lookup, or a turn without a selected project.
    pub fn recall_project_conventions(
        &self,
        target: &str,
        options: &WorkspaceMemorySearchOptions,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        let query = options.query.as_deref().unwrap_or("").trim();
        let mut projects = options.scopes.iter().filter(|s| s.scope_type == "project");
        if target.trim().is_empty()
            || projects.next().map(|s| s.scope_id.as_str()) != Some(target)
            || projects.next().is_some()
            || options.scopes.iter().any(|s| {
                matches!(s.scope_type.as_str(), "channel" | "group")
                    || (s.scope_type == "user" && s.scope_id.starts_with("im-"))
            })
            || query.is_empty()
            || IdentityQuery::new(query).local_only()
        {
            return Ok(Vec::new());
        }
        let rows = {
            let conn = self.memory_conn.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT * FROM memory_entries WHERE scope_type='project' AND scope_id=?1
                 AND memory_type='knowledge' AND status='active' AND sensitivity='normal'
                 AND (expires_at IS NULL OR julianday(expires_at)>julianday('now'))
                 AND (pinned=1 OR (origin='automatic' AND source_text IS NOT NULL))
                 ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT 24",
            )?;
            let rows = stmt.query_map([target], Self::row_to_workspace_memory)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let topic = work_topic_terms(query);
        Ok(rows
            .into_iter()
            .filter_map(super::ingest::for_recall)
            .filter(|e| !super::compaction::sensitive_project_recall(e))
            .filter(|e| {
                if e.pinned {
                    return true;
                }
                if !e.tags.iter().any(|tag| tag == "user-stated") {
                    return false;
                }
                // AI selections are evidence for related tasks, never pins.
                if e.tags.iter().any(|tag| tag == "ai-selected") {
                    return topic.is_some_and(|terms| {
                        let text = e.summary.to_ascii_lowercase();
                        terms.iter().any(|term| text.contains(term))
                    });
                }
                e.source_text
                    .as_deref()
                    .and_then(super::ingest::project_convention)
                    == Some(e.summary.as_str())
            })
            .take(4)
            .collect())
    }

    /// Only verified communication defaults may travel across unrelated tasks.
    pub fn recall_communication_preferences(
        &self,
        scopes: &[worldbase_protocol::types::MemorySearchScopeEntry],
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        let rows = self.read_user_facts(scopes, &[], false, true, 12)?;
        let mut keys = HashSet::new();
        Ok(rows
            .into_iter()
            .filter(|entry| {
                let value = super::ingest::preference_value(entry);
                super::ingest::resident_preference(&value)
                    && keys.insert(super::ingest::preference_key(&value))
            })
            .take(3)
            .collect())
    }

    fn read_user_facts(
        &self,
        scopes: &[worldbase_protocol::types::MemorySearchScopeEntry],
        category_terms: &[&str],
        pinned_only: bool,
        communication: bool,
        limit: u32,
    ) -> Result<Vec<WorkspaceMemoryEntry>> {
        let limit = limit.clamp(1, 100);
        let scope_ids: Vec<&str> = scopes
            .iter()
            .filter(|scope| scope.scope_type.trim() == "user")
            .map(|scope| scope.scope_id.trim())
            .filter(|id| !id.is_empty())
            .collect();
        if scope_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut values: Vec<String> = Vec::new();
        let mut bind = |value: &str| {
            values.push(value.to_string());
            format!("?{}", values.len())
        };
        let mut clauses = vec!["e.scope_type = 'user'".to_string()];
        let ids = scope_ids
            .iter()
            .map(|id| bind(id))
            .collect::<Vec<_>>()
            .join(", ");
        clauses.push(format!("e.scope_id IN ({ids})"));
        clauses.push("COALESCE(e.status, 'active') = 'active'".into());
        clauses.push(format!(
            "(e.expires_at IS NULL OR julianday(e.expires_at) > julianday({}))",
            bind(&super::vector::now_iso())
        ));
        if pinned_only {
            clauses.push("e.pinned = 1".into());
        }
        if communication {
            clauses.push(
                "e.fact_key LIKE 'communication:%' AND e.memory_type='user_trait'
                AND ((e.origin = 'automatic' AND e.source_text IS NOT NULL) OR e.origin='manual')"
                    .into(),
            );
        }
        let terms: Vec<&str> = category_terms
            .iter()
            .map(|term| term.trim())
            .filter(|term| !term.is_empty())
            .collect();
        if !terms.is_empty() {
            let matches = terms
                .iter()
                .map(|term| {
                    let parameter = bind(term);
                    format!(
                        "instr(lower(e.title), {parameter}) > 0 OR \
                         instr(lower(e.summary), {parameter}) > 0 OR \
                         instr(lower(e.tags_json), {parameter}) > 0 OR \
                         (NOT {LEGACY_EVIDENCE} AND instr(lower(e.source_text), {parameter}) > 0)"
                    )
                })
                .collect::<Vec<_>>()
                .join(" OR ");
            clauses.push(format!("({matches})"));
        }
        let priority = if pinned_only || communication {
            "(e.origin='manual') DESC, e.updated_at DESC,"
        } else {
            ""
        };
        let sql = format!(
            "SELECT e.* FROM memory_entries e WHERE {} \
             ORDER BY e.pinned DESC, {priority} MIN(e.evidence_count, 5) DESC, e.importance DESC, \
             COALESCE(e.last_used_at, e.updated_at) DESC, e.id LIMIT {limit}",
            clauses.join(" AND ")
        );
        let conn = self.memory_conn.lock().unwrap();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params_from_iter(values.iter()),
            Self::row_to_workspace_memory,
        )?;
        Ok(rows
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .filter_map(super::ingest::for_recall)
            .collect())
    }
}

/// Fuse retrieval ranks instead of letting the vector list evict all literal
/// hits. Both channels keep their ordering; duplicate evidence receives credit
/// from both. Personal questions favor matching user facts over agent reports.
pub fn merge_memory_recall(
    query: &str,
    lexical: Vec<WorkspaceMemoryEntry>,
    semantic: Vec<WorkspaceMemoryEntry>,
    limit: usize,
) -> Vec<WorkspaceMemoryEntry> {
    let identity = IdentityQuery::new(query);
    if identity.local_only() {
        // Masked vector ties must never override an exact local lookup.
        return lexical
            .into_iter()
            .filter(|e| identity.matches(e))
            .take(limit)
            .collect();
    }
    let mut candidates: std::collections::HashMap<String, (WorkspaceMemoryEntry, f64)> =
        std::collections::HashMap::new();
    for (entries, weight) in [(lexical, 1.1), (semantic, 1.0)] {
        for (rank, entry) in entries.into_iter().enumerate() {
            let score = weight / (60.0 + rank as f64 + 1.0);
            candidates
                .entry(entry.id.clone())
                .and_modify(|(_, total)| *total += score)
                .or_insert((entry, score));
        }
    }
    let mut candidates: Vec<_> = candidates.into_values().collect();
    let personal = is_personal_memory_query(query);
    candidates.sort_by(|(left, l_score), (right, r_score)| {
        (personal && right.scope_type == "user")
            .cmp(&(personal && left.scope_type == "user"))
            .then_with(|| r_score.total_cmp(l_score))
            .then_with(|| left.id.cmp(&right.id))
    });
    candidates
        .into_iter()
        .take(limit)
        .map(|(entry, _)| entry)
        .collect()
}

/// Suppress a conflicting default immediately, before this turn is persisted.
pub fn filter_current_corrections(query: &str, entries: &mut Vec<WorkspaceMemoryEntry>) {
    use super::ingest::{can_revoke, preference_changes, preference_key, PreferenceChange};
    let mut corrections = std::collections::HashMap::new();
    let mut revoked = HashSet::new();
    for change in preference_changes(query) {
        match change {
            PreferenceChange::Record(fact, _) => {
                if let Some(key) = preference_key(&fact) {
                    revoked.remove(&fact);
                    corrections.insert(key, fact);
                }
            }
            PreferenceChange::Revoke(fact) => {
                corrections.retain(|_, pending| pending != &fact);
                revoked.insert(fact);
            }
        }
    }
    let mut slots = HashSet::new();
    entries.retain(|e| {
        if e.scope_type != "user" {
            return true;
        }
        if revoked.contains(&e.summary) && can_revoke(e) {
            return false;
        }
        let value = super::ingest::preference_value(e);
        let Some(key) = preference_key(&value) else {
            return true;
        };
        if corrections
            .get(&key)
            .is_some_and(|current| *current != value)
        {
            return false;
        }
        // The dedicated default and pin reads precede general query hits.
        // Do not add an older competing default from a later retrieval path.
        !(key.starts_with("communication:") || key.starts_with("delivery:"))
            || slots.insert((e.scope_id.clone(), key))
    });
}

/// Apply corrections to both lexical and semantic hits, including a
/// previous value pinned by the user. A turn never edits a pin on disk.
pub fn filter_project_corrections(query: &str, entries: &mut Vec<WorkspaceMemoryEntry>) {
    use super::ingest::{project_convention, project_preference_key};
    let current = project_convention(query).and_then(project_preference_key);
    let mut selected = HashSet::new();
    entries.retain(|e| {
        if e.scope_type != "project" || e.memory_type != "knowledge" {
            return true;
        }
        let Some(key) = project_preference_key(&e.summary) else {
            return true;
        };
        current.as_ref() != Some(&key) && selected.insert((e.scope_id.clone(), key))
    });
}
