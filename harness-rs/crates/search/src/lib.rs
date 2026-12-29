//! Glob/Grep 代码搜索（基于 ripgrep 的 `ignore` crate，尊重 .gitignore）。

use anyhow::Result;
use ignore::{WalkBuilder, WalkState};
use regex::Regex;
use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use worldbase_exec::sandbox::sensitive_path;

const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 500;

/// Keep match observers and exact symbol reads on the same per-file limit.
/// The bounded channel retains at most four queued source buffers.
pub const MAX_SOURCE_SNAPSHOT_BYTES: usize = 256 * 1024;

fn walk_threads() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get().min(8))
}

fn walk_builder(root: &Path) -> WalkBuilder {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .follow_links(false)
        .filter_entry(|entry| !entry.path_is_symlink() && !sensitive_path(entry.path()))
        .require_git(false)
        .threads(walk_threads());
    builder
}

// A walker may follow a starting symlink even when follow_links is false.
// Roots can be a single file, and callers may use an alias to a secret.
fn validate_search_root(root: &Path) -> Result<()> {
    let resolved = root.canonicalize()?;
    anyhow::ensure!(
        !root.is_symlink() && !sensitive_path(root) && !sensitive_path(&resolved),
        "protected or linked search root"
    );
    Ok(())
}

/// glob 模式匹配文件列表（递归，尊重 gitignore）。
pub fn glob(root: &Path, pattern: &str, limit: usize) -> Result<Vec<PathBuf>> {
    let matcher = glob_regex(pattern)?;
    if limit == 0 {
        return Ok(Vec::new());
    }
    validate_search_root(root)?;
    let mut out = Vec::new();

    let (tx, rx) = mpsc::sync_channel(4);
    let cancelled = Arc::new(AtomicBool::new(false));
    let worker_cancelled = cancelled.clone();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let walker = walk_builder(root).build_parallel();
            walker.run(|| {
                let tx = tx.clone();
                let matcher = matcher.clone();
                let cancelled = worker_cancelled.clone();
                Box::new(move |entry| {
                    if cancelled.load(Ordering::Relaxed) {
                        return WalkState::Quit;
                    }
                    if let Ok(e) = entry {
                        let path = e.path();
                        if path.is_dir() {
                            if e.depth() > 0
                                && path
                                    .file_name()
                                    .and_then(|value| value.to_str())
                                    .map(is_ignored_dir)
                                    .unwrap_or(false)
                            {
                                return WalkState::Skip;
                            }
                            return WalkState::Continue;
                        }
                        if path.is_file() {
                            let rel = path.strip_prefix(root).unwrap_or(path);
                            if matcher.is_match(&rel.to_string_lossy())
                                && tx.send(path.to_path_buf()).is_err()
                            {
                                return WalkState::Quit;
                            }
                        }
                    }
                    WalkState::Continue
                })
            });
        });
        for path in rx {
            out.push(path);
            if out.len() >= limit {
                break;
            }
        }
        cancelled.store(true, Ordering::Relaxed);
    });
    out.sort();
    Ok(out)
}

fn is_ignored_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | ".next"
            | "dist"
            | "build"
            | "coverage"
            | ".cache"
            | ".turbo"
            | ".output"
            | "__pycache__"
            | ".venv"
            | "venv"
    )
}

/// 将用户友好的 glob（如 `**/*.rs`、`src/*.ts`）编译为 regex。
/// `**/` → 任意层级目录（可跨 0 层）；`*` → 单段内任意；`?` → 单字符。
fn glob_regex(pattern: &str) -> Result<Regex> {
    let patterns = expand_brace_patterns(pattern);
    let branches = patterns
        .iter()
        .map(|pattern| glob_pattern_regex(pattern))
        .collect::<Vec<_>>();
    Regex::new(&format!("^(?:{})$", branches.join("|"))).map_err(Into::into)
}

fn expand_brace_patterns(pattern: &str) -> Vec<String> {
    let Some(start) = pattern.find('{') else {
        return vec![pattern.to_string()];
    };
    let mut depth = 0usize;
    let mut end = None;
    for (offset, ch) in pattern[start..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(start + offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(end) = end else {
        return vec![pattern.to_string()];
    };
    let inner = &pattern[start + 1..end];
    let mut alternatives = Vec::new();
    let mut alternative_start = 0usize;
    let mut nested = 0usize;
    for (offset, ch) in inner.char_indices() {
        match ch {
            '{' => nested += 1,
            '}' => {
                if nested > 0 {
                    nested -= 1;
                }
            }
            ',' if nested == 0 => {
                alternatives.push(&inner[alternative_start..offset]);
                alternative_start = offset + 1;
            }
            _ => {}
        }
    }
    alternatives.push(&inner[alternative_start..]);
    if alternatives.len() < 2 {
        return vec![pattern.to_string()];
    }
    let prefix = &pattern[..start];
    let suffix = &pattern[end + 1..];
    alternatives
        .into_iter()
        .flat_map(|alternative| expand_brace_patterns(&format!("{prefix}{alternative}{suffix}")))
        .collect()
}

fn glob_pattern_regex(pattern: &str) -> String {
    let mut re = String::from("^");
    let mut chars = pattern.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '*' {
            if chars.peek() == Some(&'*') {
                chars.next();
                if chars.peek() == Some(&'/') {
                    chars.next();
                    re.push_str("(?:.*/)?");
                } else {
                    re.push_str(".*");
                }
            } else {
                re.push_str("[^/]*");
            }
        } else if c == '?' {
            re.push_str("[^/]");
        } else {
            re.push_str(&regex::escape(&c.to_string()));
        }
    }
    re.trim_start_matches('^').to_string()
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct GrepHit {
    pub path: String,
    pub line: u64,
    pub text: String,
    pub context_before: Vec<String>,
    pub context_after: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct GrepOptions {
    pub literal: bool,
    pub case_sensitive: bool,
    pub include_pattern: Option<String>,
    pub output_mode: GrepOutputMode,
    pub max_results: usize,
    pub context_lines: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum GrepOutputMode {
    #[default]
    Content,
    FilesWithMatches,
    Count,
}

#[derive(Debug, Clone, Default)]
pub struct GrepSummary {
    pub hits: Vec<GrepHit>,
    pub files: Vec<String>,
    pub counts: Vec<(String, usize)>,
    pub total_matches: usize,
    pub files_searched: usize,
    pub files_matched: usize,
    pub truncated: bool,
}

/// 内容搜索（等价 ripgrep 单文件版）：正则或字面量，尊重 gitignore。
pub fn grep(root: &Path, pattern: &str, literal: bool, limit: usize) -> Result<Vec<GrepHit>> {
    Ok(grep_with_options(
        root,
        pattern,
        GrepOptions {
            literal,
            case_sensitive: true,
            max_results: limit,
            ..GrepOptions::default()
        },
    )?
    .hits)
}

struct PendingHit {
    line: u64,
    text: String,
    context_before: Vec<String>,
    context_after: Vec<String>,
}

fn truncate_line(line: &str) -> String {
    line.chars().take(MAX_LINE_CHARS).collect()
}

/// Return one copyable slice of the original line around its first match.
/// Regex offsets are UTF-8 bytes, whereas the output cap counts characters.
fn matching_window(line: &str, found: std::ops::Range<usize>) -> String {
    if line.len() <= MAX_LINE_CHARS {
        return line.to_owned();
    }
    let width = line[found.clone()].chars().take(MAX_LINE_CHARS).count();
    let spare = MAX_LINE_CHARS - width;
    let right = line[found.end..].chars().take(spare / 2).count();
    let start = line[..found.start]
        .char_indices()
        .rev()
        .nth(spare - right)
        .map_or(0, |(offset, c)| offset + c.len_utf8());
    truncate_line(&line[start..])
}

fn collect_pending(
    text: &str,
    indices: &[(usize, std::ops::Range<usize>)],
    context_lines: usize,
) -> Vec<PendingHit> {
    let mut hits = Vec::with_capacity(indices.len());
    let mut before: VecDeque<String> = VecDeque::with_capacity(context_lines);
    let mut iter = text.lines().enumerate();
    let mut next_index = 0usize;
    while let Some((line_index, line)) = iter.next() {
        if next_index < indices.len() && indices[next_index].0 == line_index {
            let context_after = iter
                .clone()
                .take(context_lines)
                .map(|(_, line)| truncate_line(line))
                .collect();
            hits.push(PendingHit {
                line: (line_index + 1) as u64,
                text: matching_window(line, indices[next_index].1.clone()),
                context_before: before.iter().cloned().collect(),
                context_after,
            });
            next_index += 1;
        }
        if context_lines > 0 {
            if before.len() == context_lines {
                before.pop_front();
            }
            before.push_back(truncate_line(line));
        }
    }
    hits
}

fn content_contains_literal(content: &[u8], pattern: &str) -> bool {
    if pattern.is_empty() {
        return true;
    }
    let needle = pattern.as_bytes();
    if needle.len() > content.len() {
        return false;
    }
    match std::str::from_utf8(content) {
        Ok(text) => text.contains(pattern),
        Err(_) => content.windows(needle.len()).any(|window| window == needle),
    }
}

fn read_searchable_file(path: &Path) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return None;
    }
    let mut content = Vec::with_capacity(meta.len() as usize);
    let mut limited = file.take(MAX_FILE_BYTES + 1);
    limited.read_to_end(&mut content).ok()?;
    if content.len() as u64 > MAX_FILE_BYTES || content.contains(&0) {
        return None;
    }
    Some(content)
}

// When the selected search root is itself a file, stripping it produces
// the empty string. Match and report its basename without broadening the
// search to the parent directory.
fn search_relative<'a>(root: &Path, path: &'a Path) -> &'a Path {
    match path.strip_prefix(root) {
        Ok(rest) if rest.as_os_str().is_empty() => path.file_name().map(Path::new).unwrap_or(path),
        Ok(rest) => rest,
        Err(_) => path,
    }
}

/// Search with the full Electron-compatible option set.
pub fn grep_with_options(root: &Path, pattern: &str, options: GrepOptions) -> Result<GrepSummary> {
    grep_with_source_observer(root, pattern, options, None)
}

/// Inspect the exact UTF-8 snapshot responsible for a returned group of
/// content matches. The consumer runs synchronously on the receiver and
/// may miss large files. Metadata-only searches never offer source bytes.
pub type SourceObserver<'a> = dyn FnMut(&str, &[GrepHit]) + 'a;

pub fn grep_with_source_observer(
    root: &Path,
    pattern: &str,
    options: GrepOptions,
    mut observer: Option<&mut SourceObserver<'_>>,
) -> Result<GrepSummary> {
    validate_search_root(root)?;
    let capture = observer.is_some() && options.output_mode == GrepOutputMode::Content;
    let max_results = options.max_results.max(1);
    let context_lines = options.context_lines.min(5);
    let expression = if options.literal {
        regex::escape(pattern)
    } else {
        pattern.to_string()
    };
    let re = regex::RegexBuilder::new(&expression)
        .case_insensitive(!options.case_sensitive)
        .build()
        .map_err(|error| anyhow::anyhow!("invalid regex pattern {pattern:?}: {error}"))?;
    // Match slash-free globs on basenames as before. Path patterns are
    // evaluated only against the relative names produced by the same walker.
    let include = options
        .include_pattern
        .as_deref()
        .map(|pattern| {
            let pattern = pattern.strip_prefix("./").unwrap_or(pattern);
            let expression = expand_brace_patterns(pattern)
                .into_iter()
                .map(|part| {
                    let prefix = if part.contains('/') { "" } else { "(?s:.*/)?" };
                    format!("{prefix}{}", glob_pattern_regex(&part))
                })
                .collect::<Vec<_>>();
            Regex::new(&format!("(?i:^(?:{})$)", expression.join("|")))
                .map_err(|error| anyhow::anyhow!("invalid include pattern {pattern:?}: {error}"))
        })
        .transpose()?;
    let mut hits = Vec::new();
    let mut files = Vec::new();
    let mut counts = Vec::new();
    let mut total_matches = 0usize;
    let mut files_searched = 0usize;
    let mut files_matched = 0usize;
    let mut truncated = false;

    let mode = options.output_mode;
    let literal = options.literal;
    let case_sensitive = options.case_sensitive;
    let pattern_owned = pattern.to_string();
    let literal_contains_newline = literal && pattern.contains('\n');
    let literal_byte_check = literal && case_sensitive && !pattern.contains('\u{FFFD}');

    // Drain while walking. Bounded buffering and receiver disconnect let the
    // workers stop on the existing overflow probe, without queuing the tree.
    let cancelled = Arc::new(AtomicBool::new(false));
    let worker_cancelled = cancelled.clone();
    std::thread::scope(|scope| {
        let (tx, rx) = mpsc::sync_channel(4);
        scope.spawn(move || {
            let walker = walk_builder(root).build_parallel();
            walker.run(|| {
                let tx = tx.clone();
                let include = include.clone();
                let re = re.clone();
                let cancelled = worker_cancelled.clone();
                let pattern = pattern_owned.clone();
                Box::new(move |entry| {
                    if cancelled.load(Ordering::Relaxed) {
                        return WalkState::Quit;
                    }
                    if let Ok(e) = entry {
                        let path = e.path();
                        if path.is_dir() {
                            if e.depth() > 0
                                && path
                                    .file_name()
                                    .and_then(|value| value.to_str())
                                    .map(is_ignored_dir)
                                    .unwrap_or(false)
                            {
                                return WalkState::Skip;
                            }
                            return WalkState::Continue;
                        }
                        if path.is_file() {
                            if let Some(include) = &include {
                                let relative = search_relative(root, path).to_string_lossy();
                                #[cfg(windows)]
                                let relative = relative.replace('\\', "/");
                                if !include.is_match(&relative) {
                                    return WalkState::Continue;
                                }
                            }
                            let Some(content) = read_searchable_file(path) else {
                                return WalkState::Continue;
                            };
                            if literal_contains_newline
                                || (literal_byte_check
                                    && !content_contains_literal(&content, &pattern))
                            {
                                if tx
                                    .send((path.to_path_buf(), 0usize, Vec::new(), None))
                                    .is_err()
                                {
                                    return WalkState::Quit;
                                }
                                return WalkState::Continue;
                            }
                            let text = String::from_utf8_lossy(&content);
                            if literal && !re.is_match(&text) {
                                if tx
                                    .send((path.to_path_buf(), 0usize, Vec::new(), None))
                                    .is_err()
                                {
                                    return WalkState::Quit;
                                }
                                return WalkState::Continue;
                            }
                            // Keep regex semantics line-local (including anchors and CRLF).
                            let mut count = 0usize;
                            let mut indices = Vec::new();
                            for (line_index, line) in text.lines().enumerate() {
                                if mode == GrepOutputMode::Content && indices.len() < max_results {
                                    if let Some(found) = re.find(line) {
                                        count += 1;
                                        indices.push((line_index, found.range()));
                                    }
                                } else if re.is_match(line) {
                                    count += 1;
                                    if mode == GrepOutputMode::FilesWithMatches {
                                        break;
                                    }
                                }
                            }
                            let pending = if mode == GrepOutputMode::Content && !indices.is_empty()
                            {
                                collect_pending(&text, &indices, context_lines)
                            } else {
                                Vec::new()
                            };
                            // Move the existing bytes through the bounded channel.
                            // Never reopen a path after searching or retain all files.
                            let source = (capture
                                && !pending.is_empty()
                                && content.len() <= MAX_SOURCE_SNAPSHOT_BYTES)
                                .then_some(content);
                            if tx
                                .send((path.to_path_buf(), count, pending, source))
                                .is_err()
                            {
                                return WalkState::Quit;
                            }
                        }
                    }
                    WalkState::Continue
                })
            });
        });
        for (path, count, pending, source) in rx {
            files_searched += 1;
            if count == 0 {
                continue;
            }
            if (mode == GrepOutputMode::Content && hits.len() >= max_results)
                || (mode == GrepOutputMode::FilesWithMatches && files.len() >= max_results)
                || (mode == GrepOutputMode::Count && counts.len() >= max_results)
            {
                truncated = true;
                break;
            }
            files_matched += 1;
            total_matches += if mode == GrepOutputMode::FilesWithMatches {
                1
            } else {
                count
            };
            let relative = search_relative(root, &path)
                .to_string_lossy()
                .replace('\\', "/");
            match mode {
                GrepOutputMode::FilesWithMatches => files.push(relative),
                GrepOutputMode::Count => counts.push((relative, count)),
                GrepOutputMode::Content => {
                    if count > max_results - hits.len() {
                        truncated = true;
                    }
                    let first = hits.len();
                    for hit in pending {
                        if hits.len() >= max_results {
                            truncated = true;
                            break;
                        }
                        hits.push(GrepHit {
                            path: relative.clone(),
                            line: hit.line,
                            text: hit.text,
                            context_before: hit.context_before,
                            context_after: hit.context_after,
                        });
                    }
                    if let (Some(visit), Some(bytes)) = (observer.as_deref_mut(), source) {
                        if let Ok(text) = std::str::from_utf8(&bytes) {
                            visit(text, &hits[first..]);
                        }
                    }
                    if truncated && hits.len() >= max_results {
                        break;
                    }
                }
            }
        }
        cancelled.store(true, Ordering::Relaxed);
    });
    hits.sort_by(|a, b| (&a.path, a.line).cmp(&(&b.path, b.line)));
    files.sort();
    counts.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(GrepSummary {
        hits,
        files,
        counts,
        total_matches,
        files_searched,
        files_matched,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, ()) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.rs"), "fn main() {}\n// hello world\n").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/b.txt"), "hello grep\nsecond line\n").unwrap();
        (dir, ())
    }

    #[test]
    fn glob_finds_by_pattern() {
        let (dir, _) = setup();
        let hits = glob(dir.path(), "**/*.rs", 100).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].ends_with("a.rs"));

        let all = glob(dir.path(), "**/*", 100).unwrap();
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn grep_observer_gets_only_the_returned_hits_and_the_matching_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.py");
        let src = "needle one\nunchanged\nneedle two\n";
        std::fs::write(&path, src).unwrap();
        let opts = GrepOptions {
            literal: true,
            max_results: 1,
            ..Default::default()
        };
        let mut snapshots = 0;
        let r = grep_with_source_observer(
            &path,
            "needle",
            opts.clone(),
            Some(&mut |content, hits| {
                std::fs::write(&path, "a later version").unwrap();
                assert_eq!(content, src);
                assert_eq!(hits.len(), 1);
                assert_eq!(hits[0].line, 1);
                snapshots += 1;
            }),
        )
        .unwrap();
        assert_eq!(snapshots, 1);
        assert_eq!(r.hits[0].text, "needle one");
        assert_eq!(r.total_matches, 2);
        assert!(r.truncated);

        for (mode, data) in [
            (GrepOutputMode::Count, src.as_bytes().to_vec()),
            (GrepOutputMode::FilesWithMatches, src.as_bytes().to_vec()),
            (GrepOutputMode::Content, b"needle\xff\n".to_vec()),
            (GrepOutputMode::Content, src.repeat(9000).into_bytes()),
        ] {
            std::fs::write(&path, data).unwrap();
            let summary = grep_with_source_observer(
                &path,
                "needle",
                GrepOptions {
                    output_mode: mode,
                    ..opts.clone()
                },
                Some(&mut |_, _| panic!("unexpected source")),
            )
            .unwrap();
            assert!(summary.total_matches > 0);
        }
    }

    #[test]
    fn snapshot_and_symbol_reads_share_a_strict_per_file_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.py");
        let mut text = String::from("needle\n");
        text.push_str(&" ".repeat(MAX_SOURCE_SNAPSHOT_BYTES - text.len()));
        for extra in ["", "!"] {
            text.push_str(extra);
            std::fs::write(&path, &text).unwrap();
            let mut seen = 0;
            let found = grep_with_source_observer(
                &path,
                "needle",
                GrepOptions::default(),
                Some(&mut |source, hits| {
                    assert_eq!(source, text);
                    assert_eq!(hits.len(), 1);
                    seen += 1;
                }),
            )
            .unwrap();
            assert_eq!(found.hits.len(), 1);
            assert_eq!(seen, usize::from(extra.is_empty()));
        }
    }

    #[test]
    fn grep_literal_and_regex() {
        let (dir, _) = setup();
        let hits = grep(dir.path(), "hello world", true, 100).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line, 2);

        let hits = grep(dir.path(), r"second \w+", false, 100).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line, 2);
        assert!(hits[0].text.contains("second line"));
    }

    #[test]
    fn single_file_filter_uses_the_same_name_as_its_results() {
        let (dir, _) = setup();
        let sub = dir.path().join("sub");
        std::fs::write(sub.join("neighbor.txt"), "second line").unwrap();
        let file = sub.join("b.txt");
        for mode in [
            GrepOutputMode::Content,
            GrepOutputMode::FilesWithMatches,
            GrepOutputMode::Count,
        ] {
            let options = GrepOptions {
                literal: true,
                case_sensitive: true,
                include_pattern: Some("*.txt".into()),
                output_mode: mode,
                max_results: 10,
                context_lines: 1,
            };
            let result = grep_with_options(&file, "second line", options.clone()).unwrap();
            assert_eq!(result.files_searched, 1);
            match mode {
                GrepOutputMode::Content => assert_eq!(result.hits[0].path, "b.txt"),
                GrepOutputMode::FilesWithMatches => assert_eq!(result.files, ["b.txt"]),
                GrepOutputMode::Count => assert_eq!(result.counts, [("b.txt".into(), 1)]),
            }
            let excluded = GrepOptions {
                include_pattern: Some("*.py".into()),
                ..options
            };
            assert_eq!(
                grep_with_options(&file, "second line", excluded)
                    .unwrap()
                    .files_searched,
                0
            );
        }
    }

    #[test]
    fn grep_options_match_electron_modes_and_context() {
        let (dir, _) = setup();
        let summary = grep_with_options(
            dir.path(),
            "HELLO",
            GrepOptions {
                literal: true,
                case_sensitive: false,
                include_pattern: Some("*.txt".into()),
                output_mode: GrepOutputMode::Content,
                max_results: 10,
                context_lines: 1,
            },
        )
        .unwrap();
        assert_eq!(summary.files_searched, 1);
        assert_eq!(summary.files_matched, 1);
        assert_eq!(summary.total_matches, 1);
        assert_eq!(summary.hits[0].path, "sub/b.txt");
        assert!(summary.hits[0]
            .context_after
            .iter()
            .any(|line| line == "second line"));

        let files = grep_with_options(
            dir.path(),
            "hello",
            GrepOptions {
                literal: true,
                output_mode: GrepOutputMode::FilesWithMatches,
                max_results: 10,
                ..GrepOptions::default()
            },
        )
        .unwrap();
        assert_eq!(files.files, vec!["a.rs", "sub/b.txt"]);

        let counts = grep_with_options(
            dir.path(),
            "hello",
            GrepOptions {
                literal: true,
                output_mode: GrepOutputMode::Count,
                max_results: 10,
                ..GrepOptions::default()
            },
        )
        .unwrap();
        assert_eq!(
            counts.counts,
            vec![("a.rs".into(), 1), ("sub/b.txt".into(), 1)]
        );
    }

    #[test]
    fn grep_stream_preserves_context_counts_and_line_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("x.txt"), "α\r\nBeta\r\nβ\nBeta\nBeta\n").unwrap();
        std::fs::write(dir.path().join("bin.txt"), b"Beta\0Beta").unwrap();
        let opts = GrepOptions {
            max_results: 1,
            context_lines: 1,
            ..Default::default()
        };
        let s = grep_with_options(dir.path(), "^beta$", opts.clone()).unwrap();
        assert_eq!(
            (
                s.files_searched,
                s.files_matched,
                s.total_matches,
                s.truncated
            ),
            (1, 1, 3, true)
        );
        assert_eq!(s.hits.len(), 1);
        assert_eq!(s.hits[0].line, 2);
        assert_eq!(s.hits[0].context_before, ["α"]);
        assert_eq!(s.hits[0].context_after, ["β"]);
        let literal = GrepOptions {
            literal: true,
            ..opts
        };
        assert_eq!(
            grep_with_options(dir.path(), "Beta\nBeta", literal.clone())
                .unwrap()
                .total_matches,
            0
        );
        let files = GrepOptions {
            output_mode: GrepOutputMode::FilesWithMatches,
            ..literal.clone()
        };
        let one = grep_with_options(dir.path(), "Beta", files).unwrap();
        assert_eq!(one.files, ["x.txt"]);
        assert!(!one.truncated);
        assert_eq!(one.total_matches, 1);
        std::fs::write(dir.path().join("x.txt"), "changed").unwrap();
        assert_eq!(
            grep_with_options(dir.path(), "Beta", literal)
                .unwrap()
                .total_matches,
            0
        );
    }

    #[test]
    fn grep_stream_can_stop_with_full_queue_in_all_modes() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..200 {
            std::fs::write(dir.path().join(format!("{i}.rs")), "x\nx\n").unwrap();
        }
        for mode in [
            GrepOutputMode::Content,
            GrepOutputMode::Count,
            GrepOutputMode::FilesWithMatches,
        ] {
            let s = grep_with_options(
                dir.path(),
                "x",
                GrepOptions {
                    output_mode: mode,
                    max_results: 2,
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(s.truncated);
            assert_eq!(s.files.len() + s.counts.len() + s.hits.len(), 2);
            assert!(s.files_searched <= 3);
            assert!(s.counts.iter().all(|(_, n)| *n == 2));
        }
    }

    #[test]
    fn scoped_glob_avoids_noise_and_preserves_basename_semantics() {
        let d = tempfile::tempdir().unwrap();
        for dir in ["src/core", "tests", "src/other", "node_modules"] {
            std::fs::create_dir_all(d.path().join(dir)).unwrap();
            std::fs::write(d.path().join(dir).join("entry.rs"), "signal").unwrap();
        }
        for (pattern, n) in [
            ("*.rs", 3),
            ("src/**/*.rs", 2),
            ("./src/core/entry.rs", 1),
            ("src/*/entry.{rs,js}", 2),
            ("tests/*.rs", 1),
            ("../*.rs", 0),
        ] {
            let opt = GrepOptions {
                literal: true,
                include_pattern: Some(pattern.into()),
                max_results: 10,
                ..Default::default()
            };
            let r = grep_with_options(d.path(), "signal", opt).unwrap();
            assert_eq!(r.files_matched, n, "{pattern}");
            assert!(!r.truncated);
        }
    }

    #[test]
    fn glob_and_grep_cover_dotdirs_and_respect_ignore_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".github/workflows")).unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join(".github/workflows/ci.yml"),
            "name: CI\n# needle\n",
        )
        .unwrap();
        std::fs::write(dir.path().join(".hidden.rs"), "needle\n").unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "needle\n").unwrap();
        std::fs::write(dir.path().join("src/ignored.rs"), "needle\n").unwrap();
        std::fs::write(dir.path().join(".gitignore"), "ignored.rs\n").unwrap();
        std::fs::write(dir.path().join("src/skip.log"), "needle\n").unwrap();
        std::fs::write(dir.path().join(".ignore"), "*.log\n").unwrap();
        std::fs::write(dir.path().join("node_modules/pkg/index.js"), "needle\n").unwrap();

        let ci = dir.path().join(".github/workflows/ci.yml");
        assert_eq!(glob(dir.path(), "**/*.yml", 100).unwrap(), vec![ci.clone()]);
        assert_eq!(
            glob(dir.path(), ".github/workflows/*.yml", 100).unwrap(),
            vec![ci.clone()]
        );
        let rs = glob(dir.path(), "**/*.rs", 100).unwrap();
        assert_eq!(rs.len(), 2);
        assert!(rs.iter().any(|path| path.ends_with(".hidden.rs")));
        assert!(rs.iter().any(|path| path.ends_with("src/main.rs")));
        assert!(!rs.iter().any(|path| path.ends_with("src/ignored.rs")));
        let all = glob(dir.path(), "**/*", 100).unwrap();
        assert!(all.contains(&ci));
        assert!(!all
            .iter()
            .any(|path| path.to_string_lossy().contains("node_modules")));
        assert!(!all.iter().any(|path| path.ends_with("skip.log")));

        let summary = grep_with_options(
            dir.path(),
            "needle",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                output_mode: GrepOutputMode::FilesWithMatches,
                max_results: 100,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            summary.files,
            vec![".github/workflows/ci.yml", ".hidden.rs", "src/main.rs"]
        );
        for pattern in [".github/workflows/*.yml", "*.yml"] {
            let scoped = grep_with_options(
                dir.path(),
                "needle",
                GrepOptions {
                    literal: true,
                    case_sensitive: true,
                    include_pattern: Some(pattern.into()),
                    output_mode: GrepOutputMode::FilesWithMatches,
                    max_results: 100,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(scoped.files, vec![".github/workflows/ci.yml"], "{pattern}");
        }
    }

    #[test]
    fn glob_limit_zero_and_limit_stop_preserve_sorted_results() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..64 {
            std::fs::write(dir.path().join(format!("file-{i:02}.rs")), "x").unwrap();
        }
        assert!(glob(dir.path(), "**/*.rs", 0).unwrap().is_empty());
        for limit in [1, 5, 32] {
            let found = glob(dir.path(), "**/*.rs", limit).unwrap();
            assert_eq!(found.len(), limit);
            assert!(found.windows(2).all(|pair| pair[0] < pair[1]));
        }
        assert_eq!(glob(dir.path(), "**/*.rs", 100).unwrap().len(), 64);
    }

    #[test]
    fn grep_edges_cover_binary_size_encoding_and_line_endings() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("crlf.txt"), b"one\r\ntwo\r\nthree").unwrap();
        std::fs::write(dir.path().join("binary.bin"), b"needle\0tail\n").unwrap();
        let mut big = vec![b'a'; MAX_FILE_BYTES as usize + 1];
        big[..6].copy_from_slice(b"needle");
        std::fs::write(dir.path().join("big.txt"), big).unwrap();
        let mut nonutf8 = b"alpha\nneedle ".to_vec();
        nonutf8.extend_from_slice(&[0xff, 0xfe]);
        nonutf8.push(b'\n');
        std::fs::write(dir.path().join("nonutf8.txt"), nonutf8).unwrap();

        let anchored = grep_with_options(
            dir.path(),
            "^three$",
            GrepOptions {
                literal: false,
                case_sensitive: true,
                max_results: 10,
                context_lines: 1,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(anchored.files_searched, 2);
        assert_eq!(anchored.files_matched, 1);
        assert_eq!(anchored.total_matches, 1);
        assert_eq!(anchored.hits.len(), 1);
        assert_eq!(anchored.hits[0].path, "crlf.txt");
        assert_eq!(anchored.hits[0].line, 3);
        assert_eq!(anchored.hits[0].text, "three");
        assert_eq!(anchored.hits[0].context_before, ["two"]);
        assert!(anchored.hits[0].context_after.is_empty());

        let literal = grep(dir.path(), "needle", true, 10).unwrap();
        assert_eq!(literal.len(), 1);
        assert_eq!(literal[0].path, "nonutf8.txt");
        assert_eq!(literal[0].line, 2);
        assert!(literal[0].text.contains("needle"));

        let none = grep_with_options(
            dir.path(),
            "definitely-absent",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                output_mode: GrepOutputMode::Count,
                max_results: 10,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(none.files_searched, 2);
        assert_eq!(none.files_matched, 0);
        assert_eq!(none.total_matches, 0);
    }

    #[test]
    fn grep_truncation_context_and_long_lines_are_bounded() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("a.txt"),
            "hit one\nmid\nhit two\nmid2\nhit three\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("b.txt"), "hit\n").unwrap();

        let content = grep_with_options(
            dir.path(),
            "hit",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                max_results: 2,
                context_lines: 2,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(content.truncated);
        assert_eq!(content.hits.len(), 2);

        let single = tempfile::tempdir().unwrap();
        std::fs::write(
            single.path().join("a.txt"),
            "hit one\nmid\nhit two\nmid2\nhit three\n",
        )
        .unwrap();
        let limited = grep_with_options(
            single.path(),
            "hit",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                max_results: 2,
                context_lines: 2,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(limited.truncated);
        assert_eq!(
            (
                limited.files_searched,
                limited.files_matched,
                limited.total_matches
            ),
            (1, 1, 3)
        );
        assert_eq!(limited.hits.len(), 2);
        assert_eq!(limited.hits[0].line, 1);
        assert!(limited.hits[0].context_before.is_empty());
        assert_eq!(limited.hits[0].context_after, ["mid", "hit two"]);
        assert_eq!(limited.hits[1].line, 3);
        assert_eq!(limited.hits[1].context_before, ["hit one", "mid"]);
        assert_eq!(limited.hits[1].context_after, ["mid2", "hit three"]);
        let exact = grep_with_options(
            single.path(),
            "hit",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                max_results: 3,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!exact.truncated);
        assert_eq!(exact.hits.len(), 3);

        for mode in [GrepOutputMode::Count, GrepOutputMode::FilesWithMatches] {
            let s = grep_with_options(
                dir.path(),
                "hit",
                GrepOptions {
                    literal: true,
                    case_sensitive: true,
                    output_mode: mode,
                    max_results: 1,
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(s.truncated, "{mode:?}");
            assert_eq!(s.files_matched, 1, "{mode:?}");
            assert_eq!(s.files_searched, 2, "{mode:?}");
            match mode {
                GrepOutputMode::Count => {
                    assert_eq!(s.counts.len(), 1);
                    assert_eq!(s.total_matches, s.counts[0].1);
                }
                GrepOutputMode::FilesWithMatches => {
                    assert_eq!(s.files.len(), 1);
                    assert_eq!(s.total_matches, 1);
                }
                GrepOutputMode::Content => unreachable!(),
            }
        }
        let files = grep_with_options(
            dir.path(),
            "hit",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                output_mode: GrepOutputMode::FilesWithMatches,
                max_results: 2,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!files.truncated);
        assert_eq!(files.files, vec!["a.txt", "b.txt"]);
        assert_eq!((files.files_matched, files.total_matches), (2, 2));
        let all_content = grep_with_options(
            dir.path(),
            "hit",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                max_results: 4,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!all_content.truncated);
        assert_eq!(all_content.hits.len(), 4);
        assert_eq!(all_content.files_matched, 2);
        assert_eq!(all_content.total_matches, 4);

        let long = tempfile::tempdir().unwrap();
        let long_line = format!(
            "{}hit{}\n{}",
            "x".repeat(1000),
            "y".repeat(1000),
            "z".repeat(1000)
        );
        std::fs::write(long.path().join("long.txt"), long_line).unwrap();
        let long_hits = grep_with_options(
            long.path(),
            "hit",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                max_results: 10,
                context_lines: 1,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(long_hits.hits.len(), 1);
        assert_eq!(long_hits.hits[0].text.chars().count(), 500);
        assert!(long_hits.hits[0].text.contains("hit"));
        assert_eq!(long_hits.hits[0].context_after[0].chars().count(), 500);
    }

    #[test]
    fn grep_long_lines_keep_the_match_in_a_copyable_utf8_window() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("records.jsonl");
        let prefix = "中🌐".repeat(450);
        let middle = "字段".repeat(230);
        let lines = [
            format!("ID42{prefix}"),
            format!("{prefix}Id89{prefix}"),
            format!("{prefix}id10"),
            format!("{prefix}id77{middle}{prefix}"),
        ];
        std::fs::write(&file, lines.join("\r\n")).unwrap();
        let hits = grep(dir.path(), r"(?i)id\d+(?:字段)*", false, 10).unwrap();
        assert_eq!(hits.len(), lines.len());
        for (index, (hit, expected)) in hits
            .iter()
            .zip(["ID42", "Id89", "id10", "id77"])
            .enumerate()
        {
            assert_eq!(hit.line as usize, index + 1);
            assert_eq!(hit.text.chars().count(), MAX_LINE_CHARS);
            assert!(lines[index].contains(&hit.text));
            assert!(hit.text.contains(expected));
        }
        assert!(hits[3].text.contains(&format!("id77{middle}")));
    }

    #[test]
    fn include_pattern_supports_nested_braces_and_regex_errors_are_clear() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        for name in ["src/a.ts", "src/b.tsx", "src/c.js", "src/d.rs"] {
            std::fs::write(dir.path().join(name), "signal\n").unwrap();
        }
        let scoped = grep_with_options(
            dir.path(),
            "signal",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                include_pattern: Some("src/*.{ts,{tsx,js}}".into()),
                output_mode: GrepOutputMode::FilesWithMatches,
                max_results: 10,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(scoped.files, vec!["src/a.ts", "src/b.tsx", "src/c.js"]);

        let escaped = tempfile::tempdir().unwrap();
        std::fs::write(escaped.path().join("lines.txt"), "alpha\nbeta\n").unwrap();
        std::fs::write(escaped.path().join("paren.txt"), "(\n").unwrap();
        let newline = grep_with_options(
            escaped.path(),
            "alpha\nbeta",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                max_results: 10,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(newline.total_matches, 0);
        let literal = grep_with_options(
            escaped.path(),
            "(",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                max_results: 10,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(literal.files_matched, 1);
        let error = grep_with_options(
            escaped.path(),
            "(",
            GrepOptions {
                literal: false,
                max_results: 10,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(error.to_string().contains("invalid regex"));
    }

    #[test]
    fn explicit_root_named_like_noise_directory_is_still_searched() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("build");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.txt"), "needle\n").unwrap();
        assert_eq!(glob(&root, "**/*.txt", 10).unwrap().len(), 1);
        let summary = grep_with_options(
            &root,
            "needle",
            GrepOptions {
                literal: true,
                case_sensitive: true,
                output_mode: GrepOutputMode::FilesWithMatches,
                max_results: 10,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(summary.files, vec!["a.txt"]);
    }

    #[test]
    fn grep_and_glob_exclude_protected_files_even_as_explicit_roots() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            ".env.local",
            ".ssh/config",
            ".git/config",
            "src/client.PEM",
            "credentials.json",
        ] {
            let file = dir.path().join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "marker").unwrap();
            assert!(glob(&file, "**/*", 10).is_err());
            assert!(grep(&file, "marker", true, 10).is_err());
        }
        std::fs::write(dir.path().join("allowed.txt"), "marker").unwrap();
        #[cfg(unix)]
        {
            let alias = dir.path().join("public.txt");
            std::os::unix::fs::symlink(dir.path().join(".env.local"), &alias).unwrap();
            assert!(grep(&alias, "marker", true, 10).is_err());
        }
        assert_eq!(
            glob(dir.path(), "**/*", 10).unwrap(),
            [dir.path().join("allowed.txt")]
        );
        assert_eq!(grep(dir.path(), "marker", true, 10).unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn walkers_terminate_with_symlink_loops() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub/target.txt"), "needle\n").unwrap();
        symlink(dir.path(), dir.path().join("sub/loop")).unwrap();
        let hits = grep(dir.path(), "needle", true, 100).unwrap();
        assert_eq!(hits.len(), 1);
        assert!(hits[0].path.ends_with("sub/target.txt"));
        let files = glob(dir.path(), "**/*", 100).unwrap();
        assert!(files.iter().any(|path| path.ends_with("sub/target.txt")));
        assert!(!files
            .iter()
            .any(|path| path.to_string_lossy().contains("loop")));
    }
}
