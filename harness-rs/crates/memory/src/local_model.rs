//! Optional on-device semantic retrieval. The first pass uses
//! minishlab/blink-multilingual-64M (MIT, Model2Vec). No Python,
//! executable model code, provider, token mapping or durable user vectors.
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::{Arc, Mutex};

use crate::{
    reranker::{self, Reranker},
    Store,
};

const D: usize = 256;
const N: usize = 250_000;
const HEADER: usize = 88;
const MAX_TOKENS: usize = 8192;
pub(super) const REPO: &str = "minishlab/blink-multilingual-64M";
pub(super) const REVISION: &str = "6107aafa513a61d25f7604a2f392f1c0caeca0c9";
pub(super) const MODEL_FILES: [(&str, usize, &str); 4] = [
    (
        "tokenizer.json",
        11647800,
        "ef35c27d219591f17dede1e0c14f4c5b9ccf5240faad4b1bb24bcbf51470b97d",
    ),
    (
        "model.safetensors",
        HEADER + N * D * 4,
        "e5709f744dde2ccdff6799e608308765cb55f7ca9287f33f38bfe2d4a965b3d0",
    ),
    reranker::FILES[0],
    reranker::FILES[1],
];

#[derive(Deserialize)]
struct Dictionary {
    vocab: HashMap<String, u32>,
}
#[derive(Deserialize)]
struct Tokenizer {
    model: Dictionary,
    added_tokens: Vec<Added>,
}
#[derive(Deserialize)]
struct Added {
    id: u32,
    content: String,
    special: bool,
}

/// Per-row scales retain the learned weight of a word relative to others.
/// Keeping the weights at 8 bits cuts resident weight memory from 256 to
/// 65 MB. Only the final sentence vector is unit-normalized.
struct Row {
    scale: f32,
    values: [i8; D],
}

pub struct LocalModel {
    pub(super) reranker: Option<Reranker>,
    vocab: HashMap<String, u32>,
    phrases: HashMap<String, u32>,
    rows: Vec<Row>,
    transcript_vectors: Mutex<DerivedCache<Vector>>,
}

#[derive(Clone)]
pub(super) struct Vector([f32; D]);

impl Vector {
    pub(super) fn similarity(&self, other: &Self) -> f32 {
        let mut sums = [0.0f32; 8];
        for (x, y) in self.0.chunks_exact(8).zip(other.0.chunks_exact(8)) {
            for i in 0..8 {
                sums[i] += x[i] * y[i];
            }
        }
        sums.iter().sum::<f32>().clamp(-1., 1.)
    }
}

impl LocalModel {
    pub fn load(dir: &Path) -> Result<Arc<Self>> {
        let file = |i: usize| -> Result<File> {
            let (name, size, _) = MODEL_FILES[i];
            let f = File::open(dir.join(name)).context("missing local memory model")?;
            ensure!(
                f.metadata()?.is_file() && f.metadata()?.len() == size as u64,
                "invalid local memory model file size"
            );
            Ok(f)
        };
        let mut json = Vec::with_capacity(MODEL_FILES[0].1);
        file(0)?
            .take(MODEL_FILES[0].1 as u64)
            .read_to_end(&mut json)?;
        ensure!(
            format!("{:x}", Sha256::digest(&json)) == MODEL_FILES[0].2,
            "local memory tokenizer integrity check failed"
        );
        let tokenizer: Tokenizer = serde_json::from_slice(&json)?;
        drop(json);
        let vocab = tokenizer.model.vocab;
        // The pinned file has 220k WordPiece tokens and 30k additional
        // CJK words, matched before the per-character pre-tokenizer.
        let phrases: HashMap<_, _> = tokenizer
            .added_tokens
            .into_iter()
            .filter(|t| !t.special)
            .map(|t| (t.content, t.id))
            .collect();
        ensure!(
            vocab.len() + phrases.len() == N
                && vocab
                    .values()
                    .chain(phrases.values())
                    .all(|&i| i < N as u32),
            "invalid vocabulary"
        );
        let mut reader = BufReader::with_capacity(256 * 1024, file(1)?);
        let mut bytes = [0u8; D * 4];
        let mut digest = Sha256::new();
        reader.read_exact(&mut bytes[..HEADER])?;
        digest.update(&bytes[..HEADER]);
        let mut rows = Vec::with_capacity(N);
        for _ in 0..N {
            reader.read_exact(&mut bytes)?;
            digest.update(bytes);
            let mut row = [0.0f32; D];
            let mut largest = 0.0f32;
            for (x, raw) in row.iter_mut().zip(bytes.chunks_exact(4)) {
                *x = f32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
                largest = largest.max(x.abs());
            }
            let scale = largest.max(1.0e-12) / 127.;
            rows.push(Row {
                scale,
                values: row.map(|v| (v / scale).round() as i8),
            });
        }
        ensure!(
            format!("{:x}", digest.finalize()) == MODEL_FILES[1].2,
            "local memory model integrity check failed"
        );
        // The installed bundle includes both models. The encoder-only
        // ablation in offline evaluation omits both ranker files.
        let reranker = reranker::FILES
            .iter()
            .any(|(name, _, _)| dir.join(name).exists())
            .then(|| Reranker::load(dir))
            .transpose()?;
        Ok(Arc::new(Self {
            vocab,
            phrases,
            rows,
            reranker,
            transcript_vectors: Mutex::default(),
        }))
    }

    // The pinned tokenizer is uncased BERT WordPiece, retaining accents
    // and splitting punctuation, CJK characters and runs over 100 chars.
    fn pieces(&self, text: &str, ids: &mut Vec<u32>) {
        if text.is_empty() || ids.len() >= MAX_TOKENS {
            return;
        }
        if let Some(id) = self.vocab.get(text) {
            ids.push(*id);
            return;
        }
        let initial = ids.len();
        let mut start = 0;
        let mut rest = String::new();
        while start < text.len() && ids.len() < MAX_TOKENS {
            let token = if start == 0 {
                text
            } else {
                rest.clear();
                rest.push_str("##");
                rest.push_str(&text[start..]);
                rest.as_str()
            };
            let prefix = if start == 0 { 0 } else { 2 };
            let mut end = token.len();
            loop {
                if end <= prefix {
                    // A failed continuation makes the entire token unknown.
                    ids.truncate(initial);
                    return;
                }
                if let Some(id) = self.vocab.get(&token[..end]) {
                    ids.push(*id);
                    start += end - prefix;
                    break;
                }
                end = token[..end].char_indices().next_back().unwrap().0;
            }
        }
    }

    fn tokens(&self, text: &str) -> Vec<u32> {
        let mut ids = Vec::new();
        let mut word = String::new();
        let mut count = 0;
        let text = text.to_lowercase();
        let mut rest = text.as_str();
        while !rest.is_empty() {
            if ids.len() >= MAX_TOKENS {
                break;
            }
            let c = rest.chars().next().unwrap();
            if !c.is_ascii() && (super::search::is_cjk(c) || matches!(c as u32, 0x3040..=0x30ff)) {
                let phrase = rest
                    .char_indices()
                    .take(8)
                    .skip(1)
                    .filter_map(|(i, s)| {
                        let end = i + s.len_utf8();
                        self.phrases.get(&rest[..end]).map(|id| (*id, end))
                    })
                    .last();
                if let Some((id, size)) = phrase {
                    self.pieces(&word, &mut ids);
                    word.clear();
                    count = 0;
                    if ids.len() < MAX_TOKENS {
                        ids.push(id)
                    }
                    rest = &rest[size..];
                    continue;
                }
            }
            rest = &rest[c.len_utf8()..];
            if c == '\u{fffd}' || (c.is_control() && !c.is_whitespace()) {
                continue;
            }
            let split = matches!(c as u32,0x3400..=0x4dbf|0x4e00..=0x9fff|0xf900..=0xfaff
                |0x20000..=0x2fa1f|0x2010..=0x2027|0x3001..=0x3003|0x3008..=0x301f
                |0xff01..=0xff0f|0xff1a..=0xff20|0xff3b..=0xff40|0xff5b..=0xff65)
                || c.is_ascii_punctuation();
            if c.is_whitespace() || split || count >= 100 {
                self.pieces(&word, &mut ids);
                word.clear();
                count = 0;
            }
            if split {
                self.pieces(c.encode_utf8(&mut [0u8; 4]), &mut ids);
            } else if !c.is_whitespace() {
                word.push(c);
                count += 1;
            }
        }
        self.pieces(&word, &mut ids);
        ids
    }

    pub(super) fn encode(&self, text: &str) -> Vector {
        let mut sum = [0.0f32; D];
        for id in self.tokens(text) {
            let row = &self.rows[id as usize];
            for (v, &w) in sum.iter_mut().zip(row.values.iter()) {
                *v += row.scale * f32::from(w);
            }
        }
        let norm = sum.iter().map(|v| v * v).sum::<f32>().sqrt().max(1.0e-12);
        Vector(sum.map(|v| v / norm))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Generated once with tokenizers 0.23.3 and the pinned F32 table.
    #[test]
    #[ignore = "requires the public model directory"]
    fn wordpiece_and_quantized_vectors_match_the_reference() {
        let path = std::env::var_os("WORLDBASE_EVAL_MODEL_DIR").unwrap();
        let model = LocalModel::load(Path::new(&path)).unwrap();
        let example = "请记住本项目的发布流程，先测试再打包。";
        let query = model.encode(example);
        for (text, tokens, cos) in [
            (
                example,
                vec![
                    12718, 223492, 8282, 220262, 10165, 220401, 224231, 17534, 5278, 220385, 5324,
                    7617, 5542, 4276,
                ],
                1.0,
            ),
            (
                "My weekly report should use Markdown by default.",
                vec![
                    26653, 54628, 30081, 30078, 28210, 29372, 41572, 25913, 41627, 15,
                ],
                0.054345,
            ),
            (
                "Podemos publicar a atualização da aplicação?",
                vec![57200, 117397, 40, 46464, 40544, 25891, 123211, 32],
                0.089190,
            ),
            (
                "前回はどこまで進みましたか？",
                vec![228594, 121181, 44263, 241913, 240000, 244016, 17553],
                0.140287,
            ),
            (
                "我们使用 Rust 1.88 和 pnpm-test",
                vec![
                    220006, 220002, 50974, 18, 15, 31447, 5813, 153857, 18837, 14, 28119,
                ],
                0.172561,
            ),
            (
                "这次发布之前如何验证？",
                vec![222357, 220401, 220138, 220028, 223645, 17553],
                0.449659,
            ),
        ] {
            assert_eq!(model.tokens(text), tokens, "{text}");
            assert!(
                (model.encode(text).similarity(&query) - cos).abs() < 0.003,
                "{text}"
            );
        }
    }
}

const CACHE_LIMIT: usize = 2048;
pub(super) type ProjectionCache = DerivedCache<Projection>;

pub(super) struct DerivedCache<T> {
    by_hash: HashMap<[u8; 32], Arc<T>>,
    sequence: std::collections::VecDeque<[u8; 32]>,
}

impl<T> Default for DerivedCache<T> {
    fn default() -> Self {
        Self {
            by_hash: HashMap::new(),
            sequence: Default::default(),
        }
    }
}

pub(super) struct Projection {
    document: Vector,
    passages: Vec<(Vector, bool)>,
    statements: std::sync::OnceLock<Vec<Statement>>,
}

struct Statement {
    span: std::ops::Range<usize>,
    assertion: bool,
    experiential: bool,
    vector: Vector,
}

/// Rank with both the full query and the specific topic the user asked
/// about. Time and quantity words still participate in the full query.
pub(super) fn topic(model: &LocalModel, terms: Vec<String>) -> Option<Vector> {
    let words = terms
        .into_iter()
        .filter(|t| {
            !matches!(
                t.as_str(),
                "days"
                    | "weeks"
                    | "months"
                    | "years"
                    | "year"
                    | "week"
                    | "month"
                    | "today"
                    | "day"
                    | "old"
                    | "new"
                    | "time"
                    | "last"
                    | "order"
                    | "recently"
                    | "current"
                    | "currently"
                    | "latest"
                    | "earliest"
                    | "past"
                    | "someone"
                    | "something"
                    | "things"
                    | "type"
                    | "going"
                    | "take"
                    | "use"
                    | "since"
                    | "mention"
                    | "tips"
                    | "advice"
                    | "suggest"
                    | "suggestions"
                    | "recommend"
                    | "recommendations"
                    | "lately"
                    | "try"
                    | "trying"
                    | "having"
                    | "thinking"
                    | "think"
                    | "looking"
                    | "getting"
                    | "wondering"
                    | "idea"
                    | "ideas"
                    | "建议"
                    | "推荐"
                    | "想问"
                    | "适合"
                    | "请问"
                    | "最近"
                    | "之前"
                    | "上次"
                    | "上周"
                    | "今天"
                    | "时间"
                    | "几次"
                    | "顺序"
            )
        })
        .collect::<Vec<_>>()
        .join(" ");
    (!words.is_empty()).then(|| model.encode(&words))
}

// The spans are just features for the local ranking model. They are
// never persisted as user facts or passed to the agent as quotations.
pub(super) fn experiential(text: &str) -> bool {
    use regex::Regex;
    use std::sync::LazyLock;
    // A question can be followed by a first-hand report within the
    // same message. Distinguish it from a request or a future plan.
    static REPORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ix)
            \bi(?:['’]ve|\s+(?:have|had))?\s+
                (?:(?:just|also|recently|already|even|actually|finally|once|last|personally)\s+){0,2}
                (?:[a-z]{3,}ed|went|got|bought|made|took|met|had|began|won|read|spent|saw|gave|sent|wrote|ran|rode|told|ate|brought|left|chose|lost|paid|led|sold|flew|built|drove|grew)\b
            |我(?:最近|这周|上次|上个月|昨天|刚刚|刚|已经|曾经|之前|还|也)?[^。！？\n]{0,15}(?:过|了)
        ").unwrap()
    });
    REPORT.is_match(text)
}

pub(super) fn statement_spans(text: &str) -> Vec<(std::ops::Range<usize>, bool)> {
    let mut start = 0;
    let mut chosen = Vec::new();
    let boundaries = text.char_indices().filter_map(|(pos, c)| {
        let end = pos + c.len_utf8();
        (matches!(c, '\n' | '\r' | '。' | '！' | '？')
            || (matches!(c, '.' | '?' | '!') && text[end..].starts_with(char::is_whitespace)))
        .then_some(end)
    });
    for end in boundaries.chain(std::iter::once(text.len())) {
        let raw = &text[start..end];
        let s = raw.trim();
        let left = end - raw.trim_start().len();
        start = end;
        if s.len() < 12 || s.len() > 1800 || !first_person(s) {
            continue;
        }
        let asking = s.ends_with(['?', '？'])
            || [
                "Can you ",
                "Would you ",
                "Could you ",
                "Please ",
                "How can ",
                "I need help",
                "帮我",
                "请问",
                "可以帮我",
            ]
            .iter()
            .any(|prefix| s.starts_with(prefix));
        chosen.push((left..left + s.len(), !asking));
        if chosen.len() == 32 {
            break;
        }
    }
    chosen.sort_by_key(|(_, assertion)| !assertion);
    chosen.truncate(14);
    chosen
}

type Entry = worldbase_protocol::types::WorkspaceMemoryEntry;
fn encoded_text(e: &Entry) -> std::borrow::Cow<'_, str> {
    if e.title.is_empty() || e.summary.starts_with(&e.title) {
        std::borrow::Cow::Borrowed(&e.summary)
    } else {
        std::borrow::Cow::Owned(format!("{}\n{}", e.title, e.summary))
    }
}

#[derive(Default)]
pub(super) struct Similarity {
    pub score: f32,
    pub support: f32,
    pub recommended: bool,
    best: Vec<std::ops::Range<usize>>,
}
impl Similarity {
    pub(super) fn eligible(&self) -> bool {
        self.recommended || self.score >= 0.36
    }

    pub(super) fn focus(&self, entry: &Entry) -> Option<String> {
        if self.best.is_empty() {
            return None;
        }
        let text = encoded_text(entry);
        // The entry may have changed while the two scoped reads ran.
        let lines = self
            .best
            .iter()
            .map(|span| text.get(span.clone()))
            .collect::<Option<Vec<_>>>()?;
        Some(lines.join("\n"))
    }
}

pub(super) fn first_person(text: &str) -> bool {
    text.contains('我')
        || text
            .split(|c: char| !c.is_alphabetic())
            .filter(|s| !s.is_empty())
            .take(36)
            .any(|w| matches!(w, "I" | "i" | "my" | "My" | "me"))
}

impl LocalModel {
    fn project(&self, text: &str) -> Projection {
        let mut passages = vec![];
        let lines: Vec<_> = text
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if lines.len() > 1 && text.len() > 400 {
            let mut statements = lines
                .iter()
                .filter(|s| s.len() >= 20)
                .map(|s| (*s, first_person(s)))
                .collect::<Vec<_>>();
            statements.sort_by_key(|(_, direct)| !direct);
            for (line, direct) in statements.into_iter().take(12) {
                passages.push((self.encode(line), direct));
            }
        }
        Projection {
            document: self.encode(text),
            passages,
            statements: Default::default(),
        }
    }
}

// Only derived vectors and bounded content hashes, no identifiers,
// transcript or quoted evidence. Each lookup still starts from currently
// authorized SQLite rows. Compute expensive projections outside the lock.
fn memoize<T>(
    slot: &Mutex<DerivedCache<T>>,
    limit: usize,
    text: &str,
    project: impl FnOnce() -> T,
) -> Arc<T> {
    let key: [u8; 32] = Sha256::digest(text.as_bytes()).into();
    if let Some(hit) = slot.lock().unwrap().by_hash.get(&key) {
        return hit.clone();
    }
    let item = Arc::new(project());
    let mut cache = slot.lock().unwrap();
    if !cache.by_hash.contains_key(&key) {
        if cache.sequence.len() >= limit {
            if let Some(stale) = cache.sequence.pop_front() {
                cache.by_hash.remove(&stale);
            }
        }
        cache.sequence.push_back(key);
        cache.by_hash.insert(key, item.clone());
    }
    item
}

impl LocalModel {
    /// The recent, longer exchanges account for most tokenization work.
    /// Reserve space for new turns, so a full history scan larger than
    /// the cache cannot flush all hits before the next query reaches them.
    pub(super) fn episode_vector(&self, text: &str, admitted: &mut usize) -> Arc<Vector> {
        const LIMIT: usize = 16_384;
        if text.len() < 128 || *admitted >= LIMIT * 3 / 4 {
            return Arc::new(self.encode(text));
        }
        *admitted += 1;
        memoize(&self.transcript_vectors, LIMIT, text, || self.encode(text))
    }
}

impl Store {
    fn projection(&self, model: &LocalModel, text: &str) -> Arc<Projection> {
        memoize(&self.projections, CACHE_LIMIT, text, || model.project(text))
    }

    pub(super) fn reply_similarity(
        &self,
        model: &LocalModel,
        query: &Vector,
        text: &str,
    ) -> Similarity {
        Similarity {
            score: self.projection(model, text).document.similarity(query),
            ..Default::default()
        }
    }

    pub(super) fn local_similarity(
        &self,
        model: &LocalModel,
        query: &Vector,
        personal: bool,
        topic: Option<&Vector>,
        e: &Entry,
    ) -> Similarity {
        let text = encoded_text(e);
        let item = self.projection(model, &text);
        let overall = item.document.similarity(query);
        let mut local = overall;
        let mut stated = overall * 0.65;
        for (vector, direct) in &item.passages {
            let similarity = vector.similarity(query);
            local = local.max(similarity);
            if *direct {
                stated = stated.max(similarity)
            }
        }
        let base = if personal && !item.passages.is_empty() {
            overall * 0.25 + local * 0.35 + stated * 0.40
        } else {
            overall * 0.42 + local * 0.58
        };
        let mut result = Similarity {
            score: base,
            ..Default::default()
        };
        if let Some(topic) = topic.filter(|_| text.len() > 400 && e.memory_type == "knowledge") {
            let statements = item.statements.get_or_init(|| {
                statement_spans(&text)
                    .into_iter()
                    .map(|(span, assertion)| Statement {
                        experiential: assertion && experiential(&text[span.clone()]),
                        vector: model.encode(&text[span.clone()]),
                        span,
                        assertion,
                    })
                    .collect()
            });
            let mut scored = Vec::with_capacity(statements.len());
            for claim in statements {
                let focus = claim.vector.similarity(topic);
                let whole = claim.vector.similarity(query);
                let bonus = if claim.experiential && personal {
                    0.24
                } else if claim.assertion {
                    0.15
                } else {
                    0.
                };
                result.support = result.support.max(focus + bonus);
                // The assertion bonus alone must not pass the admission
                // threshold for an otherwise unrelated memory.
                result.score = result.score.max(focus * 0.9).max(whole * 0.9);
                scored.push((
                    0.55 * whole + 0.45 * focus + bonus * 0.5,
                    claim.span.clone(),
                ));
            }
            scored.sort_by(|a, b| b.0.total_cmp(&a.0));
            result.best = scored.into_iter().take(3).map(|(_, span)| span).collect();
        }
        result
    }
}
