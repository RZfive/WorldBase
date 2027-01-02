//! Optional local passage reranking. This is the fixed, 6-layer MS MARCO
//! MiniLM cross-encoder, not a general model loader. No dynamic libraries,
//! remote code, user-supplied weights or instructions from the text.
//! https://huggingface.co/cross-encoder/ms-marco-MiniLM-L6-v2 (Apache 2.0).
use anyhow::{ensure, Result};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

const D: usize = 384;
const HEAD: usize = 32;
const FF: usize = D * 4;
const WINDOW: usize = 224;
const VOCAB: usize = 30522;

pub(super) const REPO: &str = "cross-encoder/ms-marco-MiniLM-L6-v2";
pub(super) const REVISION: &str = "233902d25c440f23af6f7d6e94d2946bac0bee0a";
pub(super) const FILES: [(&str, usize, &str); 2] = [
    (
        "ranker-vocab.txt",
        231508,
        "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3",
    ),
    (
        "ranker-model.safetensors",
        90870598,
        "821d1aa69520101d6e0737f78a042ae25b19e5cb9160701909d10434f4aeb0ae",
    ),
];

pub(super) struct Reranker {
    vocab: HashMap<String, usize>,
    words: Vec<f32>,
    positions: Vec<f32>,
    segments: Vec<f32>,
    norm: Affine,
    layers: Vec<Layer>,
    pool: Affine,
    classifier: Affine,
}

struct Affine {
    weight: Vec<f32>,
    bias: Vec<f32>,
}

struct Layer {
    q: Affine,
    k: Affine,
    v: Affine,
    out: Affine,
    pre: Affine,
    up: Affine,
    down: Affine,
    post: Affine,
}

struct Tensors<'a> {
    index: serde_json::Value,
    data: &'a [u8],
}

impl Tensors<'_> {
    fn weights(&self, key: &str, count: usize) -> Result<Vec<f32>> {
        let info = &self.index[key];
        let start = info["data_offsets"][0].as_u64().unwrap_or(u64::MAX);
        ensure!(
            info["dtype"] == "F32" && start <= self.data.len() as u64,
            "bad tensor"
        );
        let end = start as usize + count * 4;
        ensure!(
            info["data_offsets"][1].as_u64() == Some(end as u64) && end <= self.data.len(),
            "bad tensor size"
        );
        Ok(self.data[start as usize..end]
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
            .collect())
    }
    fn affine(&self, key: &str, input: usize, output: usize) -> Result<Affine> {
        Ok(Affine {
            weight: self.weights(&format!("{key}.weight"), input * output)?,
            bias: self.weights(&format!("{key}.bias"), output)?,
        })
    }
}

impl Reranker {
    pub(super) fn load(dir: &Path) -> Result<Self> {
        let read = |i: usize| -> Result<Vec<u8>> {
            let (name, size, hash) = FILES[i];
            let path = dir.join(name);
            let meta = path.symlink_metadata()?;
            ensure!(
                meta.is_file() && meta.len() == size as u64,
                "invalid ranker file"
            );
            let mut bytes = Vec::with_capacity(size);
            std::fs::File::open(path)?
                .take(size as u64)
                .read_to_end(&mut bytes)?;
            ensure!(
                format!("{:x}", Sha256::digest(&bytes)) == hash,
                "invalid ranker checksum"
            );
            Ok(bytes)
        };
        let vocab: HashMap<_, _> = std::str::from_utf8(&read(0)?)?
            .lines()
            .enumerate()
            .map(|(i, s)| (s.to_owned(), i))
            .collect();
        ensure!(vocab.len() == VOCAB, "bad vocabulary");
        let weights = read(1)?;
        let offset = 8 + u64::from_le_bytes(weights[..8].try_into()?) as usize;
        let tensors = Tensors {
            index: serde_json::from_slice(&weights[8..offset])?,
            data: &weights[offset..],
        };
        let mut layers = Vec::new();
        for i in 0..6 {
            let load =
                |name: &str, n, m| tensors.affine(&format!("bert.encoder.layer.{i}.{name}"), n, m);
            layers.push(Layer {
                q: load("attention.self.query", D, D)?,
                k: load("attention.self.key", D, D)?,
                v: load("attention.self.value", D, D)?,
                out: load("attention.output.dense", D, D)?,
                pre: load("attention.output.LayerNorm", 1, D)?,
                up: load("intermediate.dense", D, FF)?,
                down: load("output.dense", FF, D)?,
                post: load("output.LayerNorm", 1, D)?,
            });
        }
        Ok(Self {
            vocab,
            layers,
            words: tensors.weights("bert.embeddings.word_embeddings.weight", VOCAB * D)?,
            positions: tensors.weights("bert.embeddings.position_embeddings.weight", 512 * D)?,
            segments: tensors.weights("bert.embeddings.token_type_embeddings.weight", 2 * D)?,
            norm: tensors.affine("bert.embeddings.LayerNorm", 1, D)?,
            pool: tensors.affine("bert.pooler.dense", D, D)?,
            classifier: tensors.affine("classifier", D, 1)?,
        })
    }

    fn pieces(&self, word: &str, ids: &mut Vec<usize>) {
        if word.is_empty() {
            return;
        }
        if let Some(id) = self.vocab.get(word) {
            ids.push(*id);
            return;
        }
        let before = ids.len();
        if word.chars().count() <= 100 {
            let mut remaining = word;
            while !remaining.is_empty() {
                let continuation = ids.len() > before;
                let token = if continuation {
                    format!("##{remaining}")
                } else {
                    remaining.to_owned()
                };
                let prefix = if continuation { 2 } else { 0 };
                let found = token
                    .char_indices()
                    .rev()
                    .take_while(|(pos, _)| *pos >= prefix)
                    .find_map(|(i, c)| {
                        let end = i + c.len_utf8();
                        self.vocab.get(&token[..end]).map(|id| (*id, end - prefix))
                    });
                let Some((id, len)) = found else { break };
                ids.push(id);
                remaining = &remaining[len..];
            }
            if remaining.is_empty() {
                return;
            }
        }
        ids.truncate(before);
        ids.push(100);
    }

    fn tokenize(&self, text: &str, max: usize) -> Vec<usize> {
        let mut ids = Vec::new();
        let mut word = String::new();
        for c in text.chars().take(4096).flat_map(char::to_lowercase).nfd() {
            if ids.len() >= max {
                break;
            }
            if is_combining_mark(c) || (c.is_control() && !c.is_whitespace()) || c == '\u{fffd}' {
                continue;
            }
            let split = c.is_ascii_punctuation()
                || super::search::is_cjk(c)
                || matches!(c as u32,0x2010..=0x2027|0x3001..=0x3003);
            if split || c.is_whitespace() {
                self.pieces(&word, &mut ids);
                word.clear();
            }
            if split {
                self.pieces(c.encode_utf8(&mut [0; 4]), &mut ids)
            } else if !c.is_whitespace() {
                word.push(c)
            }
        }
        self.pieces(&word, &mut ids);
        ids.truncate(max);
        ids
    }

    // One unpadded query/passage at a time. Every attention row has
    // exactly the same set of valid keys, so no padding mask is required.
    fn input(&self, query: &str, text: &str) -> (Vec<usize>, usize) {
        let mut ids = vec![101usize];
        ids.extend(self.tokenize(query, 64));
        ids.push(102);
        let split = ids.len();
        ids.extend(self.tokenize(text, WINDOW - split - 1));
        ids.push(102);
        (ids, split)
    }

    fn logit(&self, ids: &[usize], split: usize) -> f32 {
        let mut state = vec![0.0; ids.len() * D];
        for (i, (id, row)) in ids.iter().zip(state.chunks_exact_mut(D)).enumerate() {
            let segment = if i < split { 0 } else { D };
            for (j, value) in row.iter_mut().enumerate() {
                *value =
                    self.words[id * D + j] + self.positions[i * D + j] + self.segments[segment + j];
            }
        }
        self.norm.normalize(&mut state);
        for layer in &self.layers {
            layer.apply(&mut state)
        }
        let mut pooled = self.pool.forward(&state[..D]);
        for v in &mut pooled {
            *v = v.tanh()
        }
        self.classifier.forward(&pooled)[0]
    }

    pub(super) fn related(&self, query: &str, statement: &str) -> f32 {
        let (ids, boundary) = self.input(query, statement);
        self.logit(&ids, boundary)
    }

    // This model is trained for English. Leave code-only, mixed-script,
    // name-only and multilingual searches to the multilingual first pass.
    pub(super) fn applicable(query: &str) -> bool {
        if query.len() > 1024 || query.chars().any(|ch| ch.is_alphabetic() && !ch.is_ascii()) {
            return false;
        }
        let mut words = 0;
        let mut english = false;
        for word in query
            .split(|c: char| !c.is_ascii_alphabetic())
            .filter(|s| !s.is_empty())
        {
            words += 1;
            english |= matches!(
                word.to_ascii_lowercase().as_str(),
                "who"
                    | "what"
                    | "where"
                    | "when"
                    | "why"
                    | "which"
                    | "how"
                    | "was"
                    | "would"
                    | "could"
                    | "should"
                    | "did"
                    | "does"
                    | "are"
                    | "have"
                    | "has"
                    | "the"
                    | "they"
                    | "their"
                    | "we"
                    | "my"
                    | "our"
                    | "about"
            );
        }
        words >= 3 && english
    }

    /// Reorder only the strongest prefix. Every hit keeps its original
    /// evidence. Budget by both candidate count and actual sequence length,
    /// so a few large logs cannot multiply the latency of a memory lookup.
    pub(super) fn refine<T>(
        &self,
        query: &str,
        ranked: &mut [T],
        weight: f32,
        score: impl Fn(&T) -> f32,
        passage: impl Fn(&T, bool) -> (String, Option<String>),
    ) -> Vec<f32> {
        if ranked.len() < 2 || !Self::applicable(query) {
            return Vec::new();
        }
        let peak = score(&ranked[0]).max(1e-6);
        let mut tokens = 0;
        let mut context_budget = 1408usize;
        let mut order = Vec::new();
        for (index, hit) in ranked.iter().take(32).enumerate() {
            let (focused, context) = passage(hit, index < 10 && context_budget > 0);
            let (ids, split) = self.input(query, &focused);
            tokens += ids.len();
            if tokens > 3584 {
                break;
            }
            let mut relevance = self.logit(&ids, split);
            // For long statements a narrow span can miss a qualification
            // elsewhere in the same note. Limit the additional reading to
            // a few leading hits, without taking slots from other sources.
            if let Some(text) = context {
                let (other, boundary) = self.input(query, &text);
                if ids != other && other.len() <= context_budget {
                    context_budget -= other.len();
                    relevance = 0.65 * relevance + 0.35 * self.logit(&other, boundary);
                }
            }
            let value = score(hit) / peak + weight * relevance / 12.;
            order.push((index, value));
        }
        order.sort_by(|a, b| b.1.total_cmp(&a.1));
        let refined = order.iter().map(|(_, score)| *score).collect();
        let mut positions: Vec<_> = (0..order.len()).collect();
        for (target, (original, _)) in order.into_iter().enumerate() {
            let current = positions.iter().position(|p| *p == original).unwrap();
            positions.swap(target, current);
            ranked.swap(target, current);
        }
        refined
    }
}

impl Affine {
    fn forward(&self, x: &[f32]) -> Vec<f32> {
        let width = self.weight.len() / self.bias.len();
        let mut y = product(x, &self.weight, width, true);
        for row in y.chunks_exact_mut(self.bias.len()) {
            for (value, bias) in row.iter_mut().zip(&self.bias) {
                *value += bias
            }
        }
        y
    }
    fn normalize(&self, x: &mut [f32]) {
        for row in x.chunks_exact_mut(D) {
            let mean = row.iter().sum::<f32>() / D as f32;
            let variance = row.iter().map(|v| (v - mean) * (v - mean)).sum::<f32>() / D as f32;
            let scale = 1. / (variance + 1.0e-12_f32).sqrt();
            for ((v, w), b) in row.iter_mut().zip(&self.weight).zip(&self.bias) {
                *v = (*v - mean) * scale * w + b;
            }
        }
    }
}

impl Layer {
    fn apply(&self, x: &mut [f32]) {
        let n = x.len() / D;
        let q = self.q.forward(x);
        let k = self.k.forward(x);
        let v = self.v.forward(x);
        let mut joined = vec![0.; x.len()];
        for offset in (0..D).step_by(HEAD) {
            let head = |xs: &[f32]| {
                let mut out = Vec::with_capacity(n * HEAD);
                for row in xs.chunks_exact(D) {
                    out.extend_from_slice(&row[offset..offset + HEAD])
                }
                out
            };
            let mut logits = product(&head(&q), &head(&k), HEAD, true);
            for row in logits.chunks_exact_mut(n) {
                let peak = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                let mut sum = 0.;
                for v in &mut *row {
                    *v = ((*v - peak) / (HEAD as f32).sqrt()).exp();
                    sum += *v;
                }
                for v in row {
                    *v /= sum
                }
            }
            let values = product(&logits, &head(&v), n, false);
            for (dest, row) in joined.chunks_exact_mut(D).zip(values.chunks_exact(HEAD)) {
                dest[offset..offset + HEAD].copy_from_slice(row);
            }
        }
        for (v, update) in x.iter_mut().zip(self.out.forward(&joined)) {
            *v += update
        }
        self.pre.normalize(x);
        let mut wide = self.up.forward(x);
        // Fast GELU approximation. Regression tests compare the resulting
        // end-to-end logits, not just the matrix product.
        for v in &mut wide {
            let a = *v;
            *v = 0.5 * a * (1. + (0.7978846 * a * (1. + 0.044715 * a * a)).tanh());
        }
        let reduced = self.down.forward(&wide);
        for (v, update) in x.iter_mut().zip(reduced) {
            *v += update
        }
        self.post.normalize(x);
    }
}

// Row-major A[m,k] times either B[k,n] or B[n,k] transposed. No views
// or padding. The two backends have the same validated slice contract.
fn product(a: &[f32], b: &[f32], k: usize, transpose: bool) -> Vec<f32> {
    let m = a.len() / k;
    let n = b.len() / k;
    assert!(m > 0 && n > 0 && m.max(n).max(k) <= FF && a.len() == m * k && b.len() == k * n);
    let mut out = vec![0.; m * n];
    // SAFETY: the shape checks bound every strided address below. The
    // unique output is contiguous, initialized, and cannot alias either input.
    #[cfg(target_vendor = "apple")]
    unsafe {
        #[link(name = "Accelerate", kind = "framework")]
        extern "C" {
            fn cblas_sgemm(
                order: i32,
                ta: i32,
                tb: i32,
                m: i32,
                n: i32,
                k: i32,
                alpha: f32,
                a: *const f32,
                lda: i32,
                b: *const f32,
                ldb: i32,
                beta: f32,
                c: *mut f32,
                ldc: i32,
            );
        }
        let (m, n, k) = (m as i32, n as i32, k as i32);
        const ROW_MAJOR: i32 = 101;
        const NO_TRANS: i32 = 111;
        const TRANS: i32 = 112;
        cblas_sgemm(
            ROW_MAJOR,
            NO_TRANS,
            if transpose { TRANS } else { NO_TRANS },
            m,
            n,
            k,
            1.,
            a.as_ptr(),
            k,
            b.as_ptr(),
            if transpose { k } else { n },
            0.,
            out.as_mut_ptr(),
            n,
        );
    }
    #[cfg(not(target_vendor = "apple"))]
    portable_product(a, b, k, transpose, &mut out);
    out
}

#[cfg(any(not(target_vendor = "apple"), test))]
fn portable_product(a: &[f32], b: &[f32], k: usize, transpose: bool, out: &mut [f32]) {
    let m = a.len() / k;
    let n = b.len() / k;
    assert!(
        m > 0
            && n > 0
            && m.max(n).max(k) <= FF
            && a.len() == m * k
            && b.len() == k * n
            && out.len() == m * n
    );
    let (row, col) = if transpose {
        (1, k as isize)
    } else {
        (n as isize, 1)
    };
    // SAFETY: dimensions checked above. Inputs are contiguous (B may be
    // read transposed), output has no aliases and is exactly m by n.
    unsafe {
        matrixmultiply::sgemm(
            m,
            k,
            n,
            1.,
            a.as_ptr(),
            k as isize,
            1,
            b.as_ptr(),
            row,
            col,
            0.,
            out.as_mut_ptr(),
            n as isize,
            1,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_and_native_agree_on_both_strides() {
        for (m, k, n) in [
            (1, 3, 1),
            (13, 32, 5),
            (2, 384, 1536),
            (7, 384, 384),
            (1, 1536, 384),
        ] {
            let x: Vec<f32> = (0..m * k).map(|i| (i % 17) as f32 * 0.01).collect();
            for transpose in [true, false] {
                let y: Vec<f32> = (0..k * n).map(|i| (i % 7) as f32 * 0.02).collect();
                let out = product(&x, &y, k, transpose);
                let mut portable = vec![0.0; m * n];
                portable_product(&x, &y, k, transpose, &mut portable);
                for (i, v) in out.iter().enumerate() {
                    let expected = (0..k)
                        .map(|j| {
                            x[i / n * k + j]
                                * y[if transpose {
                                    (i % n) * k + j
                                } else {
                                    j * n + i % n
                                }]
                        })
                        .sum::<f32>();
                    assert!(
                        (v - expected).abs() < 0.0002 && (portable[i] - expected).abs() < 0.0002
                    );
                }
            }
        }
    }

    #[test]
    fn keep_non_english_identifiers_and_code_queries_on_the_first_pass() {
        assert!(Reranker::applicable("Where did we stop?"));
        for query in [
            "之前 how 做的",
            "npm ci packages",
            "what is 日本語",
            "which?",
            "l'historique de l'équipe",
        ] {
            assert!(!Reranker::applicable(query), "{query}");
        }
    }

    #[test]
    #[ignore = "requires verified public model files in WORLDBASE_EVAL_MODEL_DIR"]
    fn local_ranker_matches_fp32_bert_reference() {
        let path = std::env::var_os("WORLDBASE_EVAL_MODEL_DIR").unwrap();
        let r = Reranker::load(Path::new(&path)).unwrap();
        // Independent reference using the official tokenizer and FP32
        // weights with exact erf GELU, no padding or softmax over logits.
        for (query, passage, reference) in [
            (
                "Which tool runs our tests?",
                "Use cargo test to run the package's integration suite.",
                -1.4256684,
            ),
            (
                "Which tool runs our tests?",
                "My cat is called Pluto.",
                -11.172566,
            ),
            (
                "What is the correct order?",
                "First build, then test. Finally, package the artifacts.",
                -11.179535,
            ),
            (
                "Where were we?",
                "We fixed the framework regression and verified the app on a phone.",
                -10.801112,
            ),
            (
                "What was my local café?",
                "Our favorite café used to be Sunset.",
                -3.960818,
            ),
        ] {
            let (ids, split) = r.input(query, passage);
            let actual = r.logit(&ids, split);
            assert!(
                (actual - reference).abs() < 0.01,
                "{actual} expected {reference}"
            );
        }
        let (ids, split) = r.input(&"long query ".repeat(999), &"many words ".repeat(999));
        assert_eq!((ids.len(), split), (WINDOW, 66));
    }
}
