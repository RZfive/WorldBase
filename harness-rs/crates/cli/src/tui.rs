//! The full-screen renderer owns only the foreground chat task. Command handlers
//! are shared with the inline terminal and scripts. No global stdout redirection.
mod activity;
mod identity;
mod markdown;
mod orbit;
mod tools;
use crate::commands::Menu;
use crate::terminal::{clean, color, ctrl, Raw};
pub(crate) use activity::{busy, pending, Activity, InlineIndicator};
use anyhow::{bail, ensure, Result};
use crossterm::{
    cursor::{Hide, MoveTo, Show},
    event::{
        self, DisableMouseCapture, EnableMouseCapture, Event, KeyCode, KeyEventKind, MouseEventKind,
    },
    execute, queue,
    terminal::{self, Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen},
};
pub(crate) use orbit::editor_event;
use std::{
    cell::RefCell,
    collections::VecDeque,
    future::Future,
    io::{self, Write},
    sync::atomic::{AtomicBool, Ordering},
};
pub(crate) use tools::{
    description as tool_description, stop_tools, tool_done, tool_start, HistoryTools,
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

tokio::task_local! { static UI: RefCell<Screen>; }

macro_rules! output {
    ($($arg:tt)*) => { $crate::tui::line(&format!($($arg)*)) };
}
pub(crate) use output;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Style {
    #[default]
    Plain,
    Title,
    Action,
    User,
    Muted,
    Border,
    Current,
    Brand,
    Focus,
    Star,
    Violet,
    Twilight,
    Halo,
    Ice,
    Peach,
    Code,
    Error,
}
impl Style {
    fn ansi(self) -> &'static str {
        match self {
            Self::Plain => "",
            Self::Title => "1",
            Self::Brand => "38;5;81",
            Self::Focus => "38;5;111",
            Self::Star => "38;5;222",
            Self::Violet => "38;5;141",
            Self::Twilight => "38;5;61",
            Self::Halo => "38;5;159",
            Self::Ice => "38;5;231",
            Self::Peach => "38;5;216",
            Self::Action => "38;5;85",
            Self::User => "1;38;5;117",
            Self::Muted => "38;5;248",
            Self::Border => "38;5;239",
            Self::Current => "1;38;5;158;48;5;23",
            Self::Code => "33",
            Self::Error => "1;31",
        }
    }
}
// Keep style runs separate from untrusted text. Offsets refer to sanitized
// UTF-8, so clipping to a terminal column never cuts through an ANSI code.
#[derive(Default, Clone, Debug, PartialEq, Eq)]
struct Row(Style, String, Vec<(usize, Style)>);
fn row(style: Style, text: impl Into<String>) -> Row {
    Row(style, text.into(), vec![])
}
impl Row {
    fn then(mut self, style: Style, text: &str) -> Self {
        self.2.push((self.1.len(), style));
        self.1.push_str(text);
        self
    }

    fn right(self, style: Style, text: &str, width: usize) -> Self {
        let space = width.saturating_sub(self.1.width());
        if space < 6 || text.is_empty() {
            return self;
        }
        let text = fit(text, space - 2);
        self.then(
            style,
            &format!("{}{text}", " ".repeat(space - text.width())),
        )
    }

    fn write(&self, out: &mut impl Write, width: usize, colors: bool) -> io::Result<()> {
        let mut text = fit(&self.1, width);
        if !colors {
            return write!(out, "{text}");
        }
        if self.0 == Style::Current {
            text.push_str(&" ".repeat(width.saturating_sub(text.width())));
        }
        let mut from = 0;
        let mut style = self.0;
        for (to, next) in self.2.iter().copied().chain([(text.len(), Style::Plain)]) {
            // A sanitized or elided suffix may change the final byte boundary.
            if to > text.len() || !text.is_char_boundary(to) {
                continue;
            }
            let span = &text[from..to];
            if style == Style::Plain || span.is_empty() {
                write!(out, "{span}")?;
            } else {
                write!(out, "\x1b[{}m{span}\x1b[0m", style.ansi())?;
            }
            from = to;
            style = next;
        }
        Ok(())
    }
}

// Terminal widths are in cells. Never split a combining sequence or leave an
// escape sequence from a model, a project name or a pasted string in a row.
fn fit(text: &str, width: usize) -> String {
    let s = clean(text).replace(['\n', '\t'], " ");
    if s.width() <= width {
        return s;
    }
    let mut out = String::new();
    let mut col = 0;
    for g in s.graphemes(true) {
        if col + g.width() >= width {
            break;
        }
        out.push_str(g);
        col += g.width();
    }
    if width > 0 {
        out.push('…');
    }
    out
}

#[derive(Default)]
struct Panel {
    chat: bool,
    menu: bool,
    busy: bool,
    rows: Vec<Row>,
    cursor: Option<(usize, usize)>,
}
#[derive(Default)]
struct Block {
    markdown: bool,
    tools: Option<tools::Group>,
    style: Style,
    text: String,
    rendered: Vec<Row>,
    width: usize,
}
impl Block {
    fn layout(&mut self, width: usize) -> &[Row] {
        if self.width == width && !self.rendered.is_empty() {
            return &self.rendered;
        }
        self.width = width;
        self.rendered.clear();
        if let Some(group) = &self.tools {
            self.rendered = group.rows(width);
            return &self.rendered;
        }
        if self.markdown {
            self.rendered = markdown::render(&self.text, width);
            return &self.rendered;
        }
        for body in self.text.split('\n') {
            let style = self.style;
            let mut part = String::new();
            let mut col = 0;
            for g in body.graphemes(true) {
                let g = if g == "\t" { "    " } else { g };
                if col + g.width() > width && !part.is_empty() {
                    self.rendered.push(row(style, std::mem::take(&mut part)));
                    col = 0;
                }
                col += g.width();
                part.push_str(g);
            }
            self.rendered.push(row(style, part));
        }
        &self.rendered
    }
}

#[derive(Default)]
pub struct Header {
    pub folder: String,
    pub title: String,
    pub mode: String,
    pub model: String,
    pub provider: String,
    pub source: String,
    pub ready: bool,
    pub plan: bool,
    pub attached: bool,
    pub effort: String,
    pub skills: Vec<String>,
}

#[derive(Default)]
struct Screen {
    transcript: VecDeque<Block>,
    scroll: usize,
    max_scroll: usize,
    streaming: bool,
    header: Header,
    orbit: Option<orbit::Target>,
    phase: usize,
    last_busy: Option<activity::Stamp>,
    draft: String,
    followup: Option<String>,
    feedback: Option<String>,
    tool_rows: Vec<(u16, usize)>,
    controls: Vec<(u16, std::ops::Range<usize>, &'static str)>,
    previous: Vec<Row>,
    size: (u16, u16),
    suspended: bool,
    editing_secret: bool,
}
impl Screen {
    fn push(&mut self, style: Style, text: &str) {
        self.feedback = None;
        self.last_busy = None;
        self.streaming = false;
        if self.transcript.len() >= 1500 {
            self.transcript.pop_front();
        }
        self.transcript.push_back(Block {
            style,
            text: clean(text),
            ..Default::default()
        });
    }

    fn compose(
        &mut self,
        panel: Panel,
        width: usize,
        height: usize,
    ) -> (Vec<Row>, Option<(u16, u16)>) {
        self.controls.clear();
        self.tool_rows.clear();
        self.orbit = None;
        let mut frame = Vec::with_capacity(height);
        if height < 4 || width < 12 {
            return (vec![row(Style::Error, "窗口太小，请放大终端")], None);
        }
        let panel_height = panel.rows.len().min(height - 2);
        let area = height - panel_height;
        let w = width.saturating_sub(4).max(2);
        let welcome = self.transcript.is_empty() && !self.editing_secret;
        if panel.chat && area > 3 {
            let globe = welcome
                .then(|| self.header.globe_origin(width, area - 3))
                .flatten();
            self.orbit = Some(match globe {
                Some((x, y)) => {
                    // The command menu replaces the welcome shortcuts.
                    let x = if panel.menu {
                        ((width - orbit::WIDTH) / 2) as u16
                    } else {
                        x
                    };
                    orbit::Target::Globe(x, y + 3)
                }
                None => orbit::Target::Logo,
            });
        }
        frame.extend(self.masthead(width, panel.chat && area > 3));
        if area > 3 {
            frame.push(row(Style::Border, format!("  {}", "─".repeat(w))));
        } else {
            frame.truncate(1);
        }
        let available = area - frame.len();
        if welcome {
            if !panel.menu {
                frame.extend(self.header.welcome(width, available));
            } else if let Some(orbit::Target::Globe(x, y)) = self.orbit {
                frame.resize(usize::from(y), Row::default());
                frame.extend((0..orbit::HEIGHT).map(|i| orbit::row_at(i, usize::from(x))));
            }
        } else {
            let total = self
                .transcript
                .iter_mut()
                .map(|b| b.layout(w).len())
                .sum::<usize>();
            self.max_scroll = total.saturating_sub(available);
            self.scroll = self.scroll.min(self.max_scroll);
            let start = self.max_scroll - self.scroll;
            let interactive = !panel.menu && (panel.chat || panel.busy || panel.cursor.is_none());
            for (index, line) in self
                .transcript
                .iter()
                .enumerate()
                .flat_map(|(index, block)| block.rendered.iter().map(move |line| (index, line)))
                .skip(start)
                .take(available)
            {
                if interactive
                    && self.transcript[index]
                        .tools
                        .as_ref()
                        .is_some_and(tools::Group::expandable)
                {
                    self.tool_rows.push((frame.len() as u16, index));
                }
                let mut visible = line.clone();
                visible.1.insert_str(0, "  ");
                for (offset, _) in &mut visible.2 {
                    *offset += 2;
                }
                frame.push(visible);
            }
        }
        frame.resize(area, Row::default());
        let skip = panel.rows.len() - panel_height;
        let cursor = panel.cursor.and_then(|(x, y)| {
            if y < skip || y >= panel.rows.len() {
                None
            } else {
                Some((x.min(width - 1) as u16, (area + y - skip) as u16))
            }
        });
        frame.extend(panel.rows.into_iter().skip(skip));
        (frame, cursor)
    }

    fn draw(&mut self, panel: Panel) -> Result<()> {
        self.last_busy = None;
        let size = terminal::size().unwrap_or((80, 24));
        let w = usize::from(size.0.saturating_sub(1));
        let h = usize::from(size.1);
        // A scroll notice can replace the separator, never the activity or
        // a queued message. The composer stays anchored to the last row.
        let top = if panel.busy {
            h.saturating_sub(2)
        } else {
            h.saturating_sub(panel.rows.len())
        };
        let show_scroll = !panel.menu && top >= 2 && top < h;
        let old_orbit = self.orbit;
        let (mut frame, cursor) = self.compose(panel, w, h);
        // The cached frame is the still image underneath the animation.
        // Retain its live phase across keystrokes and repaint only when the
        // underlying rows change, e.g. a resize or an opening menu.
        let rebase = old_orbit != self.orbit
            || size != self.size
            || self
                .orbit
                .is_some_and(|target| target.rows().any(|i| self.previous.get(i) != frame.get(i)));
        if rebase {
            self.phase = 0;
        }
        if self.scroll > 0 && show_scroll && top < frame.len() {
            frame[top] = row(
                Style::Code,
                format!("  ↑ 回看 {} 行   ·   Ctrl+L 回到底部", self.scroll),
            );
        }
        if !rebase && cursor.is_none() && self.previous == frame {
            return Ok(());
        }
        let mut out = io::stderr().lock();
        queue!(out, Hide)?;
        if self.size != size || self.previous.is_empty() {
            self.size = size;
            self.previous.clear();
            queue!(out, Clear(ClearType::All))?;
        }
        let colors = color();
        for (i, r) in frame.iter().enumerate() {
            if self.previous.get(i) == Some(r)
                && !(rebase
                    && [old_orbit, self.orbit]
                        .into_iter()
                        .flatten()
                        .any(|o| o.rows().contains(&i)))
            {
                continue;
            }
            queue!(out, MoveTo(0, i as u16), Clear(ClearType::CurrentLine))?;
            r.write(&mut out, w, colors)?;
        }
        if let Some((x, y)) = cursor {
            queue!(out, MoveTo(x, y), Show)?;
        }
        out.flush()?;
        self.previous = frame;
        Ok(())
    }
}

fn with_screen(f: impl FnOnce(&mut Screen)) {
    let _ = UI.try_with(|state| f(&mut state.borrow_mut()));
}
fn draw(panel: Panel) -> Result<()> {
    UI.with(|state| state.borrow_mut().draw(panel))
}
pub fn active() -> bool {
    UI.try_with(|state| !state.borrow().suspended)
        .unwrap_or(false)
}

pub fn keep_draft(text: &str) {
    with_screen(|s| s.draft = fit(text, usize::from(s.size.0)));
}

pub(crate) fn save_followup(text: String) {
    with_screen(|s| {
        s.followup = Some(text);
        s.feedback = Some("补充指令未发送，已保留为草稿".to_owned());
    });
}

pub(crate) fn take_followup() -> Option<String> {
    UI.with(|s| s.borrow_mut().followup.take())
}

pub fn prompt_ready() {
    with_screen(|s| {
        // A new input cycle can follow a fast command with no intermediate
        // draw. Refresh the prompt and its margin only.
        s.last_busy = None;
        s.previous.truncate(s.previous.len().saturating_sub(2));
        s.draft.clear();
        s.scroll = 0;
    });
}

// MCP connections and other background tasks do not inherit UI. Serialize
// tracing writes and screen transitions on stderr so a late warning cannot
// scroll the terminal behind the renderer's cached frame.
static ALT_SCREEN: AtomicBool = AtomicBool::new(false);

pub fn diagnostics() -> impl Write {
    use tracing_subscriber::fmt::writer::EitherWriter;
    let err = io::stderr().lock();
    if ALT_SCREEN.load(Ordering::Relaxed) {
        EitherWriter::B(io::sink())
    } else {
        EitherWriter::A(err)
    }
}

fn enter() -> Result<()> {
    let mut err = io::stderr().lock();
    ALT_SCREEN.store(true, Ordering::Relaxed);
    execute!(
        err,
        EnterAlternateScreen,
        EnableMouseCapture,
        Hide,
        Clear(ClearType::All)
    )?;
    Ok(())
}
fn leave() {
    let mut err = io::stderr().lock();
    let _ = execute!(err, DisableMouseCapture, Show, LeaveAlternateScreen);
    ALT_SCREEN.store(false, Ordering::Relaxed);
}
struct Guard;
impl Drop for Guard {
    fn drop(&mut self) {
        leave();
    }
}

pub async fn run<F: Future<Output = Result<()>>>(future: F) -> Result<()> {
    let _guard = Guard;
    enter()?;
    UI.scope(RefCell::new(Screen::default()), future).await
}

// Connect can open a browser or print a one-time link. Keep this flow on
// the native terminal, outside both the chat transcript and input history.
pub async fn account<F: Future<Output = Result<()>>>(future: F) -> Result<()> {
    if !active() {
        return future.await;
    }
    with_screen(|s| s.suspended = true);
    leave();
    let result = future.await;
    if result.is_ok() {
        eprintln!("按 Enter 返回 WorldBase…");
        let _raw = Raw::enter()?;
        loop {
            if let Event::Key(k) = event::read()? {
                if matches!(k.code, KeyCode::Enter | KeyCode::Esc) || ctrl(&k, 'c') {
                    break;
                }
            }
        }
    }
    with_screen(|s| {
        s.suspended = false;
        s.previous.clear();
    });
    enter()?;
    result
}

pub fn header(header: Header) {
    with_screen(|s| s.header = header);
}

pub fn header_mode(mode: String) {
    with_screen(|s| s.header.mode = mode);
}

pub fn reset() {
    with_screen(|s| {
        s.transcript.clear();
        s.tool_rows.clear();
        s.followup = None;
        s.streaming = false;
        s.max_scroll = 0;
        s.scroll = 0;
    });
}
pub fn line(text: &str) {
    if active() {
        with_screen(|s| s.push(Style::Plain, text));
    } else {
        println!("{text}");
    }
}
/// Show the last setting change at the composer, outside chat history.
pub fn feedback(text: &str) {
    if active() {
        with_screen(|s| s.feedback = Some(clean(text)));
    } else {
        println!("{}", clean(text));
    }
}

pub(crate) fn clear_feedback() {
    with_screen(|s| s.feedback = None);
}

pub fn notice(text: &str) {
    with_screen(|s| s.push(Style::Muted, text.trim_end()));
}
pub fn error(text: &str) {
    with_screen(|s| s.push(Style::Error, &format!("! {text}")));
}
pub fn user(text: &str) {
    with_screen(|s| {
        s.scroll = 0;
        s.push(Style::User, &format!("◆  {text}"));
    });
}
// Replayed assistant messages share their renderer with live answers. Keep
// shell output, diagnostic lines and literal user prompts out of Markdown.
pub fn history_answer(text: &str) -> io::Result<()> {
    if active() {
        with_screen(|s| {
            s.push(Style::Plain, text);
            s.transcript.back_mut().unwrap().markdown = true;
        });
    } else {
        let width = usize::from(terminal::size().unwrap_or((80, 24)).0.saturating_sub(3)).max(2);
        let mut out = io::stdout().lock();
        for (index, line) in markdown::render(&clean(text), width)
            .into_iter()
            .enumerate()
        {
            write!(out, "{}", if index == 0 { "● " } else { "  " })?;
            line.write(&mut out, width, color())?;
            writeln!(out)?;
        }
    }
    Ok(())
}

pub fn answer(text: &str) {
    with_screen(|s| {
        if !s.streaming {
            s.push(Style::Plain, "");
            s.transcript.back_mut().unwrap().markdown = true;
            s.streaming = true;
        }
        let block = s.transcript.back_mut().unwrap();
        block.text.push_str(&clean(text));
        block.rendered.clear();
        s.last_busy = None;
    });
}
pub fn finish_answer() {
    with_screen(|s| s.streaming = false);
}
pub fn retry() {
    with_screen(|s| {
        if s.streaming {
            s.last_busy = None;
            s.transcript.pop_back();
        }
        s.streaming = false;
    });
}

pub fn scroll(event: &Event) -> bool {
    if !active() {
        return false;
    }
    if tools::toggle_tools(event) {
        return true;
    }
    let step = match event {
        Event::Mouse(m) if m.kind == MouseEventKind::ScrollUp => 3,
        Event::Mouse(m) if m.kind == MouseEventKind::ScrollDown => -3,
        Event::Key(k) if k.kind != KeyEventKind::Release => {
            let page = terminal::size()
                .unwrap_or((80, 24))
                .1
                .saturating_sub(9)
                .max(1) as isize;
            if k.code == KeyCode::PageUp || ctrl(k, 'b') {
                page
            } else if k.code == KeyCode::PageDown || ctrl(k, 'f') {
                -page
            } else if ctrl(k, 'l') {
                isize::MIN
            } else {
                return false;
            }
        }
        _ => return false,
    };
    with_screen(|s| {
        s.last_busy = None;
        s.scroll = s.scroll.saturating_add_signed(step).min(s.max_scroll);
    });
    true
}

fn rule(width: usize, active: bool) -> Row {
    let accent = if active { Style::Action } else { Style::Focus };
    row(accent, "  ━━━").then(Style::Border, &"─".repeat(width.saturating_sub(5)))
}

const FIELD: &str = "  ▌ ";

fn input_field(label: &str, text: &str, placeholder: Option<&str>) -> Row {
    let field = row(Style::Action, FIELD).then(Style::Brand, label);
    if let Some(tip) = placeholder {
        // The caret rests on a blank cell before the first wide glyph.
        field.then(Style::Muted, " ").then(Style::Muted, tip)
    } else {
        field.then(Style::Plain, text)
    }
}

fn motion_enabled() -> bool {
    color() && std::env::var_os("WORLDBASE_REDUCED_MOTION").is_none()
}

pub fn picker(p: &crate::terminal::Picker<'_>, max: usize, w: u16, h: u16) -> Result<usize> {
    let width = usize::from(w.saturating_sub(3));
    let n = p.matches.len();
    let pos = if n == 0 { 0 } else { p.focus + 1 };
    let mut title = row(Style::Action, "  ◉  ").then(Style::Title, p.title);
    if p.multi() {
        title = title.then(Style::Action, &format!("   已选 {}", p.marked()));
    }
    let counter = format!("{pos} / {n}");
    let mut rows = vec![title.right(Style::Muted, &counter, width)];
    if h >= 13 {
        rows.insert(0, rule(width, false));
    }
    let search_row = rows.len();
    let mut search = row(Style::Brand, "  │ ");
    let query = fit(&p.query, width.saturating_sub(5));
    search = if p.query.is_empty() {
        search.then(Style::Muted, " 输入关键词筛选")
    } else {
        search
            .then(Style::Plain, &query)
            .right(Style::Muted, "Ctrl+U 清空", width)
    };
    rows.push(search);
    let first = rows.len();
    let name_width = p.name_width.min(width.saturating_sub(14) / 2);
    for i in p.visible(max) {
        let (mark, text) = p.item(i);
        let selected = i == p.focus;
        let mut option = if selected {
            row(Style::Current, "  ▸ ").then(Style::Current, mark)
        } else {
            row(Style::Plain, "    ").then(Style::Action, mark)
        };
        let style = if selected {
            Style::Current
        } else {
            Style::Plain
        };
        if let Some((name, detail)) = text.split_once("  ·  ") {
            let name = name.trim_end();
            let gap = " ".repeat(name_width.saturating_sub(name.width()));
            let secondary = if selected {
                Style::Current
            } else {
                Style::Muted
            };
            option = option
                .then(style, name)
                .then(secondary, &format!("{gap}  ·  {detail}"));
        } else {
            option = option.then(style, text);
        }
        rows.push(option);
    }
    if n == 0 {
        rows.push(row(Style::Star, "    没有匹配项，按 Ctrl+U 清空再试"));
    }
    // Keep the search field under the cursor as the results shrink.
    rows.resize(first + p.len().min(max), Row::default());
    if !p.hint.is_empty() && h >= 11 && p.hint.width() + 2 <= width {
        rows.push(row(Style::Muted, format!("  {}", p.hint)));
    }
    if h >= 13 {
        UI.with(|state| {
            let s = state.borrow();
            if !s.draft.is_empty() {
                rows.push(row(Style::Action, "  ▌ ").then(Style::Muted, &s.draft));
            }
        });
    }
    let keys = match (p.multi(), width >= 62) {
        (true, true) => "  ↑↓ 选择    空格 勾选    Ctrl+X 全清    Enter 应用    Esc 取消",
        (true, false) => "  空格 勾选   Enter 应用   Esc 取消",
        (false, true) => "  ↑↓ 选择    PgUp / PgDn 翻页    Enter 确认    Esc 取消",
        (false, false) => "  ↑↓ 选择   Enter 确认   Esc 取消",
    };
    rows.push(row(Style::Muted, keys));
    let top = usize::from(h).saturating_sub(rows.len() - first);
    draw(Panel {
        menu: true,
        rows,
        cursor: Some((4 + query.width(), search_row)),
        ..Panel::default()
    })?;
    Ok(top)
}

pub fn control_at(column: u16, row: u16) -> Option<&'static str> {
    UI.with(|state| {
        let s = state.borrow();
        s.controls
            .iter()
            .find(|(y, range, _)| *y == row && range.contains(&usize::from(column)))
            .map(|(_, _, command)| *command)
    })
}

// A transient panel keeps the draft, its selection and the transcript intact.
pub fn shortcuts() -> Result<()> {
    const KEYS: &[(&str, &str)] = &[
        ("F2 / Ctrl+G", "供应商"),
        ("F3 / Ctrl+O", "模型"),
        ("F4", "思考强度"),
        ("F5", "技能多选"),
        ("/", "查看命令"),
        ("Ctrl+P", "命令面板"),
        ("Ctrl+N /n", "新建会话"),
        ("Ctrl+T /r", "继续会话"),
        ("/new 标题", "命名新会话"),
        ("/clear /c", "清空当前会话"),
        ("Enter", "发送"),
        ("Ctrl+J", "换行"),
        ("@路径 Tab", "补全文件路径"),
        ("↑ ↓ / Ctrl+R", "浏览或搜索历史"),
        ("PgUp / PgDn", "回看对话"),
        ("Ctrl+L", "回到底部"),
        ("F6", "展开或收起工具"),
        ("点击工具组", "查看每项进度"),
        ("Enter / Tab", "立即补充或排队"),
        ("↑ ↓", "编辑排队消息"),
        ("Enter / Ctrl+D", "保存修改或撤回"),
        ("Esc", "取消补充或停止"),
        ("Ctrl+C", "停止当前任务"),
        ("Ctrl+D", "空输入时退出"),
        ("/help", "全部命令"),
    ];
    let mut offset = 0usize;
    loop {
        let (w, h) = terminal::size().unwrap_or((80, 24));
        let width = usize::from(w.saturating_sub(3));
        let cols = if width >= 66 { 2 } else { 1 };
        let lines = KEYS.chunks(cols);
        let limit = usize::from(h.saturating_sub(6)).max(1);
        let max = lines.len().saturating_sub(limit);
        offset = offset.min(max);
        let hint = if max > 0 {
            "↑↓ 浏览   Esc 返回"
        } else {
            "Esc 返回"
        };
        let mut rows = vec![
            rule(width, true),
            row(Style::Title, "  快捷键").right(Style::Muted, hint, width),
            Row::default(),
        ];
        for pair in lines.skip(offset).take(limit) {
            let mut line = Row::default();
            for (i, (key, label)) in pair.iter().enumerate() {
                let indent = 2 + i * (width / cols) - line.1.width();
                line = line
                    .then(Style::Action, &" ".repeat(indent))
                    .then(Style::Action, key)
                    .then(Style::Plain, &" ".repeat(15 - key.width()))
                    .then(Style::Plain, label);
            }
            rows.push(line);
        }
        rows.push(Row::default());
        draw(Panel {
            menu: true,
            rows,
            ..Panel::default()
        })?;
        match crate::terminal::read_event()? {
            Event::Key(k) if k.kind != KeyEventKind::Release => match k.code {
                KeyCode::Esc | KeyCode::F(1) | KeyCode::Enter => return Ok(()),
                _ if ctrl(&k, 'c') || ctrl(&k, 'd') => return Ok(()),
                KeyCode::Up => offset = offset.saturating_sub(1),
                KeyCode::Down => offset += 1,
                KeyCode::PageUp => offset = offset.saturating_sub(limit),
                KeyCode::PageDown => offset += limit,
                _ => {}
            },
            Event::Mouse(m) => match m.kind {
                MouseEventKind::Down(_) => return Ok(()),
                MouseEventKind::ScrollUp => offset = offset.saturating_sub(3),
                MouseEventKind::ScrollDown => offset += 3,
                _ => {}
            },
            _ => {}
        }
    }
}

pub fn editor(
    prompt: &str,
    hint: &str,
    input: &[String],
    cursor: (usize, u16),
    menu: &Menu,
    selected: usize,
    chat: bool,
) -> Result<()> {
    let (w, h) = terminal::size().unwrap_or((80, 24));
    let mut rows = Vec::new();
    let width = w.saturating_sub(3) as usize;
    let choices = &menu.items;
    if let Some(choice) = choices.get(selected) {
        let max = usize::from(h.saturating_sub(12)).clamp(1, 7);
        let start = (selected + 1).saturating_sub(max);
        let title = if menu.sub {
            "子命令"
        } else {
            "快捷命令"
        };
        let keys = if width < 40 {
            "  Esc 返回"
        } else if width < 66 {
            "  ↑↓ 选  Enter 确认  Esc 返回"
        } else if matches!(choice.name, "/skill" | "/model" | "/effort") {
            "    ↑↓ 选择    Enter 或 Tab 打开列表    Esc 返回"
        } else {
            "    ↑↓ 选择    Enter 确认    Tab 补全    Esc 返回"
        };
        let index = format!("{} / {}", selected + 1, choices.len());
        rows.push(
            row(Style::Title, format!("  {title}"))
                .then(Style::Muted, keys)
                .right(Style::Muted, &index, width),
        );
        for (i, item) in choices.iter().enumerate().skip(start).take(max) {
            let size = if menu.sub {
                21
            } else if width < 52 {
                12
            } else {
                17
            };
            let item_row = if selected == i {
                row(
                    Style::Current,
                    format!("  › {:<size$} {}", item.name, item.label),
                )
                .right(Style::Current, item.alias, width)
            } else {
                row(Style::Action, format!("    {:<size$} ", item.name))
                    .then(Style::Plain, item.label)
                    .right(Style::Muted, item.alias, width)
            };
            rows.push(item_row);
        }
        rows.push(row(Style::Brand, "  ↳ ").then(Style::Muted, choice.hint));
    } else if let Some(tip) = menu.hint {
        rows.push(row(Style::Brand, "  ↳ ").then(Style::Muted, tip).right(
            Style::Muted,
            "Enter 确认   Esc 返回",
            width,
        ));
    } else if !hint.is_empty() {
        rows.push(row(Style::Muted, hint));
    } else if chat && h >= 12 {
        UI.with(|state| {
            if let Some(message) = &state.borrow().feedback {
                rows.push(row(Style::Action, "  ✓ ").then(Style::Muted, message));
            }
        });
    }
    rows.push(rule(width, chat));
    let height = rows.len();
    let prefix = fit(if chat { "" } else { prompt }, w.saturating_sub(7) as usize);
    for (i, text) in input.iter().enumerate() {
        let label = if i == 0 {
            prefix.clone()
        } else {
            " ".repeat(prefix.width())
        };
        let tip = if chat && input.len() == 1 && text.is_empty() {
            Some(UI.with(|state| {
                let s = state.borrow();
                if !s.header.ready {
                    "输入 /provider 添加供应商"
                } else if s.header.plan {
                    "输入任务，先生成计划"
                } else if s.header.attached {
                    "输入你想了解的图片内容"
                } else {
                    "输入任务…"
                }
            }))
        } else {
            None
        };
        rows.push(input_field(&label, text, tip));
    }
    draw(Panel {
        chat,
        menu: !choices.is_empty(),
        rows,
        cursor: Some((
            FIELD.width() + prefix.width() + cursor.1 as usize,
            height + cursor.0,
        )),
        ..Panel::default()
    })
}

pub fn secret() -> Result<String> {
    let _raw = Raw::enter()?;
    let mut value = String::new();
    with_screen(|s| s.editing_secret = true);
    let result = (|| loop {
        let prompt = "  API Key（隐藏输入） › ";
        draw(Panel {
            rows: vec![
                rule(
                    usize::from(terminal::size().unwrap_or((80, 24)).0.saturating_sub(3)),
                    false,
                ),
                row(Style::Title, prompt),
                row(Style::Muted, "  Enter 保存 · Ctrl+U 清空 · Esc 取消"),
            ],
            cursor: Some((prompt.width(), 1)),
            ..Panel::default()
        })?;
        match event::read()? {
            Event::Paste(v) => value.push_str(v.trim()),
            Event::Key(k) if k.kind != KeyEventKind::Release => match k.code {
                KeyCode::Enter => return Ok(value),
                KeyCode::Backspace => {
                    value.pop();
                }
                _ if k.code == KeyCode::Esc || ctrl(&k, 'c') || ctrl(&k, 'd') => {
                    bail!("已取消，未保存密钥")
                }
                _ if ctrl(&k, 'u') => value.clear(),
                KeyCode::Char(c) if !c.is_control() => value.push(c),
                _ => {}
            },
            _ => {}
        }
        ensure!(value.len() <= 16_384, "密钥过长");
    })();
    with_screen(|s| s.editing_secret = false);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn styles_follow_cell_width_and_do_not_change_plain_text() {
        let r = row(Style::Brand, "/model")
            .then(Style::Plain, "  模型")
            .right(Style::Muted, "/m", 20);
        let mut out = Vec::new();
        r.write(&mut out, 20, false).unwrap();
        assert_eq!(String::from_utf8(out).unwrap(), "/model  模型      /m");
        for width in 1..20 {
            let mut bytes = vec![];
            r.write(&mut bytes, width, true).unwrap();
            assert!(String::from_utf8(bytes).is_ok());
        }
        let header = Header {
            folder: "~/项目".into(),
            mode: "严格授权".into(),
            model: "qwen3".into(),
            provider: "本地".into(),
            ready: true,
            ..Default::default()
        };
        let bar = Screen {
            header,
            ..Default::default()
        }
        .masthead(80, false);
        assert!(bar[0].1.contains("WorldBase") && bar[0].1.contains("~/项目"));
        assert!(bar[1].1.contains("本地 / qwen3"));
        assert!(bar.iter().all(|line| line.1.width() <= 80));
    }

    #[test]
    fn narrow_header_preserves_authorization_and_controls_use_cell_coordinates() {
        let mut screen = Screen {
            header: Header {
                folder: "~/很长的目录/中文项目".into(),
                mode: "3 张附图  ·  桌面已接入  ·  严格授权".into(),
                provider: "内部模型供应商".into(),
                model: "test-model-name-with-a-very-long-suffix".into(),
                effort: "minimal".into(),
                ready: true,
                ..Default::default()
            },
            ..Default::default()
        };
        for width in 30..150 {
            let (frame, _) = screen.compose(
                Panel {
                    chat: true,
                    ..Panel::default()
                },
                width,
                10,
            );
            assert!(frame[0].1.contains("严格授权"), "{width} {:?}", frame[0]);
            assert!(!frame[1].1.contains("F2"));
            assert!(
                frame[..2].iter().all(|r| r.1.width() <= width - 2),
                "{width} {:?}",
                &frame[..2]
            );
            let mut actions = vec![];
            for (y, area, command) in &screen.controls {
                let text = &frame[*y as usize].1;
                let label = text
                    .graphemes(true)
                    .scan(0, |col, g| {
                        let start = *col;
                        *col += g.width();
                        Some((start, g))
                    })
                    .filter_map(|(col, g)| area.contains(&col).then_some(g))
                    .collect::<String>();
                if *y == 0 {
                    assert_eq!(label, "F1 快捷键");
                    assert_eq!(*command, "/help");
                } else {
                    assert!(label.ends_with('▾') && !label.starts_with(' '), "{label}");
                    actions.push(*command);
                }
            }
            assert_eq!(actions, crate::commands::QUICK);
        }
        screen.compose(Panel::default(), 90, 9);
        assert!(screen.controls.is_empty());
    }

    #[test]
    fn orbit_stays_out_of_conversation_and_input_rows() {
        use orbit::Target::{Globe, Logo};
        let mut screen = Screen::default();
        screen.header.ready = true;
        let chat = || Panel {
            chat: true,
            ..Panel::default()
        };
        let (rows, _) = screen.compose(chat(), 92, 19);
        assert_eq!(screen.orbit, Some(Globe(8, 6)));
        assert!(rows.iter().all(|r| r.1.width() <= 92));
        screen.compose(chat(), 50, 12);
        assert_eq!(screen.orbit, Some(Logo));
        let (menu, _) = screen.compose(
            Panel {
                menu: true,
                ..chat()
            },
            92,
            19,
        );
        assert_eq!(screen.orbit, Some(Globe(30, 6)));
        assert!(menu.iter().all(|r| !r.1.contains("/plan")));
        screen.push(Style::User, "hi");
        let (rows, _) = screen.compose(chat(), 92, 19);
        assert_eq!(screen.orbit, Some(Logo));
        assert!(rows[0].1.contains("WorldBase"));
        assert_eq!(rows[3].1.trim(), "hi");
        screen.compose(Panel::default(), 92, 19);
        assert_eq!(screen.orbit, None);
        screen.compose(chat(), 15, 8);
        assert_eq!(screen.orbit, None);
    }

    #[test]
    fn narrow_rows_keep_graphemes_and_strip_terminal_codes() {
        assert_eq!(fit("a\u{301}世界", 4), "a\u{301}世…");
        assert!(!fit("a\x1b[31m\n\u{202e}b", 60).contains(char::is_control));
        let mut block = Block {
            text: "代码🌍\na\u{301}b".into(),
            ..Default::default()
        };
        let narrow = block.layout(4);
        assert_eq!(
            narrow.iter().map(|r| r.1.as_str()).collect::<Vec<_>>(),
            ["代码", "🌍", "a\u{301}b"]
        );
        assert_eq!(block.layout(8).len(), 2);
    }

    #[test]
    fn scroll_and_resize_leave_the_composer_pinned() {
        let mut s = Screen::default();
        for i in 0..30 {
            s.push(Style::Plain, &format!("line {i}"));
        }
        let panel = || Panel {
            rows: vec![row(Style::Title, "input"), row(Style::Muted, "hint")],
            cursor: Some((4, 0)),
            ..Panel::default()
        };
        for (w, h) in [(80, 12), (30, 9), (120, 24)] {
            s.scroll = 0;
            let (frame, cursor) = s.compose(panel(), w, h);
            assert_eq!(cursor, Some((4, h as u16 - 2)));
            assert_eq!(frame[h - 3].1.trim(), "line 29");
            assert_eq!(frame[h - 2].1, "input");
            s.scroll = usize::MAX;
            let (frame, _) = s.compose(panel(), w, h);
            assert_eq!(frame[3].1.trim(), "line 0");
            assert_eq!(frame[h - 2].1, "input");
        }
    }

    #[tokio::test]
    async fn streamed_text_is_replaced_on_retry_and_never_leaks_to_other_tasks() {
        assert!(!active());
        UI.scope(RefCell::new(Screen::default()), async {
            assert!(active());
            user("hello");
            answer("partial");
            answer(" answer");
            retry();
            answer("new");
            answer(" answer");
            finish_answer();
            UI.with(|s| {
                let s = s.borrow();
                assert_eq!(s.transcript.len(), 2);
                assert_eq!(s.transcript[1].text, "new answer");
            });
            assert!(!tokio::spawn(async { active() }).await.unwrap());
        })
        .await;
        assert!(!active());
    }
}
