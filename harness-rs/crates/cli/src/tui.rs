//! The full-screen renderer owns only the foreground chat task. Command handlers
//! are shared with the inline terminal and scripts. No global stdout redirection.
use crate::commands::Menu;
use crate::terminal::{clean, color, ctrl, Raw};
use anyhow::{bail, ensure, Result};
use crossterm::{
    cursor::{Hide, MoveTo, Show},
    event::{
        self, DisableMouseCapture, EnableMouseCapture, Event, KeyCode, KeyEventKind, MouseEventKind,
    },
    execute, queue,
    terminal::{self, Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen},
};
use std::{
    cell::RefCell,
    collections::VecDeque,
    future::Future,
    io::{self, Write},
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
    Code,
    Error,
}
impl Style {
    fn ansi(self) -> &'static str {
        match self {
            Self::Plain => "",
            Self::Title => "1",
            Self::Brand => "1;38;5;81",
            Self::Focus => "38;5;68",
            Self::Star => "38;5;221",
            Self::Action => "38;5;79",
            Self::User => "1;38;5;111",
            Self::Muted => "38;5;246",
            Self::Border => "38;5;239",
            Self::Current => "1;38;5;159;48;5;24",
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

fn paired(left: &str, right: &str, width: usize) -> String {
    if width < right.width() + 17 {
        return fit(left, width);
    }
    let left = fit(left, width - right.width() - 2);
    format!(
        "{left}{}{right}",
        " ".repeat(width.saturating_sub(left.width() + right.width()))
    )
}

#[derive(Default)]
struct Panel {
    rows: Vec<Row>,
    cursor: Option<(usize, usize)>,
}
#[derive(Default)]
struct Block {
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
        let mut fence = false;
        for line in self.text.split('\n') {
            let mut style = self.style;
            let mut body = line;
            if style == Style::Plain {
                if line.trim_start().starts_with("```") {
                    fence = !fence;
                    style = Style::Border;
                } else if fence {
                    style = Style::Code;
                } else if let Some(title) = line
                    .strip_prefix("### ")
                    .or_else(|| line.strip_prefix("## "))
                    .or_else(|| line.strip_prefix("# "))
                {
                    style = Style::Title;
                    body = title;
                }
            }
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
struct Screen {
    transcript: VecDeque<Block>,
    scroll: usize,
    max_scroll: usize,
    streaming: bool,
    folder: String,
    model: String,
    ready: bool,
    plan: bool,
    attached: bool,
    mode: String,
    title: String,
    previous: Vec<Row>,
    size: (u16, u16),
    suspended: bool,
    editing_secret: bool,
}
impl Screen {
    fn masthead(&self, width: usize, expanded: bool) -> Vec<Row> {
        let version = concat!("  v", env!("CARGO_PKG_VERSION"));
        let edge = width.saturating_sub(2);
        let mode = if self.plan {
            Style::Star
        } else {
            Style::Action
        };
        if expanded {
            // A compact pixel version of the desktop mascot, in terminal cells.
            let indent = 16;
            let space = edge.saturating_sub(indent + self.mode.width() + 4);
            return vec![
                row(Style::Action, "    ▄██▀▀▄ ")
                    .then(Style::Star, " ✦  ")
                    .then(Style::Title, " WorldBase")
                    .then(Style::Muted, version)
                    .right(Style::Muted, &self.title, edge),
                row(Style::Brand, "   █▀ ")
                    .then(Style::Plain, "● ◡ ◠")
                    .then(Style::Brand, " █   ")
                    .then(Style::Plain, &fit(&self.folder, edge - indent)),
                row(Style::Focus, "    ▀█▀  ▀█▀    ")
                    .then(Style::Muted, &fit(&self.model, space))
                    .right(mode, &self.mode, edge),
            ];
        }
        let folder = fit(&self.folder, edge.saturating_sub(19 + self.mode.width()));
        vec![
            row(Style::Brand, "  ◈ WorldBase")
                .then(Style::Plain, &format!("   {folder}"))
                .right(mode, &self.mode, edge),
            row(
                Style::Muted,
                format!("  {}", fit(&self.model, edge.saturating_sub(2))),
            )
            .right(Style::Muted, &self.title, edge),
        ]
    }

    fn push(&mut self, style: Style, text: &str) {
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
        let mut frame = Vec::with_capacity(height);
        if height < 4 || width < 12 {
            return (vec![row(Style::Error, "窗口太小，请放大终端")], None);
        }
        let panel_height = panel.rows.len().min(height - 2);
        let area = height - panel_height;
        let w = width.saturating_sub(4).max(2);
        let welcome = self.transcript.is_empty() && !self.editing_secret;
        let choosing = panel.rows.iter().any(|r| r.0 == Style::Current);
        let expanded = welcome && width >= 60 && area >= 7;
        frame.extend(self.masthead(width, expanded));
        if area > 3 {
            frame.push(row(Style::Border, format!("  {}", "─".repeat(w))));
        } else {
            frame.truncate(1);
        }
        let available = area - frame.len();
        if welcome {
            let mut tips = Vec::new();
            if !choosing {
                if available >= 8 {
                    tips.push(Row::default());
                }
                let (title, suggestion) = if !self.ready {
                    (
                        "先接入一个模型",
                        "使用自己的 API 或本地模型，无需登录 WorldBase。",
                    )
                } else if self.plan {
                    (
                        "先制定计划",
                        "输入目标生成方案，确认后用 /plan off 退出只读模式。",
                    )
                } else {
                    (
                        "想在这个项目里做什么？",
                        "试试输入「梳理这个项目的启动流程」",
                    )
                };
                tips.push(row(Style::Title, format!("  {title}")));
                if available >= 8 {
                    tips.push(row(Style::Muted, format!("  {suggestion}")));
                    tips.push(Row::default());
                }
                let actions = if self.ready {
                    [
                        if self.plan {
                            ("/plan off", "恢复执行权限")
                        } else {
                            ("/plan", "先看方案，确认后再动手")
                        },
                        ("/resume", "继续上次的工作"),
                        ("/model", "切换对话模型"),
                        ("/provider", "接入 API 或本地模型"),
                    ]
                } else {
                    [
                        ("/provider add", "跟随向导添加模型"),
                        ("/provider init", "生成外部配置文件"),
                        ("/provider list", "查看已配置的供应商"),
                        ("/model", "选择可用的模型"),
                    ]
                };
                for (name, desc) in actions.into_iter().chain([("/next", "查看下一步建议")])
                {
                    let size = if self.ready { 14 } else { 18 };
                    tips.push(
                        row(Style::Action, format!("  {name:<size$}")).then(Style::Plain, desc),
                    );
                }
            }
            frame.extend(tips.into_iter().take(available));
        } else {
            let total = self
                .transcript
                .iter_mut()
                .map(|b| b.layout(w).len())
                .sum::<usize>();
            self.max_scroll = total.saturating_sub(available);
            self.scroll = self.scroll.min(self.max_scroll);
            let start = self.max_scroll - self.scroll;
            for Row(style, text, _) in self
                .transcript
                .iter()
                .flat_map(|b| b.rendered.iter())
                .skip(start)
                .take(available)
            {
                frame.push(row(*style, format!("  {text}")));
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

    fn draw(&mut self, mut panel: Panel) -> Result<()> {
        let size = terminal::size().unwrap_or((80, 24));
        let w = usize::from(size.0.saturating_sub(1));
        let h = usize::from(size.1);
        if self.scroll > 0 && !panel.rows.is_empty() {
            panel.rows[0] = row(
                Style::Code,
                format!("  ↑ 回看 {} 行   ·   Ctrl+L 回到底部", self.scroll),
            );
        }
        let (frame, cursor) = self.compose(panel, w, h);
        let mut out = io::stderr().lock();
        queue!(out, Hide)?;
        if self.size != size || self.previous.is_empty() {
            self.size = size;
            self.previous.clear();
            queue!(out, Clear(ClearType::All))?;
        }
        let colors = color();
        for (i, r) in frame.iter().enumerate() {
            if self.previous.get(i) == Some(r) {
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

pub fn prompt_ready() {
    with_screen(|s| {
        // A new input cycle can follow a fast command with no intermediate
        // draw. Refresh its key hints, keeping the transcript untouched.
        s.previous.pop();
        s.scroll = 0;
    });
}

fn enter() -> Result<()> {
    execute!(
        io::stderr(),
        EnterAlternateScreen,
        EnableMouseCapture,
        Hide,
        Clear(ClearType::All)
    )?;
    Ok(())
}
fn leave() {
    let _ = execute!(
        io::stderr(),
        DisableMouseCapture,
        Show,
        LeaveAlternateScreen
    );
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

pub fn header(
    folder: &str,
    model: &str,
    ready: bool,
    mode: &str,
    title: &str,
    plan: bool,
    attached: bool,
) {
    with_screen(|s| {
        s.folder = folder.to_owned();
        s.model = model.to_owned();
        s.ready = ready;
        s.plan = plan;
        s.attached = attached;
        s.mode = mode.to_owned();
        s.title = title.to_owned();
    });
}

pub fn reset() {
    with_screen(|s| {
        s.transcript.clear();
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
pub fn notice(text: &str) {
    with_screen(|s| s.push(Style::Muted, text.trim_end()));
}
pub fn error(text: &str) {
    with_screen(|s| s.push(Style::Error, &format!("! {text}")));
}
pub fn user(text: &str) {
    with_screen(|s| {
        s.scroll = 0;
        s.push(Style::User, &format!("› {text}"));
    });
}
pub fn answer(text: &str) {
    with_screen(|s| {
        if !s.streaming {
            s.push(Style::Plain, "");
            s.streaming = true;
        }
        let block = s.transcript.back_mut().unwrap();
        block.text.push_str(&clean(text));
        block.rendered.clear();
    });
}
pub fn finish_answer() {
    with_screen(|s| s.streaming = false);
}
pub fn retry() {
    with_screen(|s| {
        if s.streaming {
            s.transcript.pop_back();
        }
        s.streaming = false;
    });
}

pub fn scroll(event: &Event) -> bool {
    if !active() {
        return false;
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
    with_screen(|s| s.scroll = s.scroll.saturating_add_signed(step).min(s.max_scroll));
    true
}

fn rule() -> Row {
    row(
        Style::Border,
        "─".repeat(terminal::size().unwrap_or((80, 24)).0.saturating_sub(1) as usize),
    )
}
pub fn busy(mark: &str, status: &str) -> Result<()> {
    draw(Panel {
        rows: vec![
            rule(),
            row(Style::Title, format!("  {mark} {status}")),
            row(Style::Muted, "  PgUp / PgDn 回看   ·   Ctrl+L 回到底部"),
        ],
        cursor: None,
    })
}

fn options(items: &[String], selected: usize, max: usize) -> Vec<Row> {
    let start = (selected + 1).saturating_sub(max);
    items
        .iter()
        .enumerate()
        .skip(start)
        .take(max)
        .map(|(i, text)| {
            if selected == i {
                row(Style::Current, format!("  › {text}"))
            } else {
                row(Style::Plain, format!("    {text}"))
            }
        })
        .collect()
}
pub fn picker(
    title: &str,
    query: &str,
    items: &[String],
    selected: usize,
    max: usize,
) -> Result<()> {
    let mut rows = vec![rule(), row(Style::Title, format!("  {title}  › {query}"))];
    rows.extend(options(items, selected, max));
    if title == "下一步" && !items.is_empty() {
        rows.push(row(
            Style::Muted,
            "  选中草稿后可以继续编辑，按 Enter 才会发送。",
        ));
    }
    if items.is_empty() {
        rows.push(row(Style::Muted, "  没有匹配项"));
    }
    rows.push(row(
        Style::Muted,
        "  输入筛选   ·   ↑↓ 选择   ·   Enter 确认   ·   Esc 取消",
    ));
    draw(Panel { rows, cursor: None })
}
pub fn editor(
    prompt: &str,
    hint: &str,
    input: &[String],
    cursor: (usize, u16),
    menu: &Menu,
    selected: usize,
) -> Result<()> {
    let (w, h) = terminal::size().unwrap_or((80, 24));
    let mut rows = Vec::new();
    let width = w.saturating_sub(3) as usize;
    let choices = &menu.items;
    let mut footer = hint.to_owned();
    if let Some(choice) = choices.get(selected) {
        let max = usize::from(h.saturating_sub(12)).clamp(1, 7);
        let start = (selected + 1).saturating_sub(max);
        let title = if menu.sub {
            "子命令"
        } else {
            "快捷命令"
        };
        let help = if width >= 56 {
            "    输入中文或英文筛选"
        } else {
            ""
        };
        let index = format!("{} / {}", selected + 1, choices.len());
        rows.push(
            row(Style::Title, format!("  {title}"))
                .then(Style::Muted, help)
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
        footer = "  ↑↓ 选择    Enter 确认    Tab 补全    Esc 返回".into();
    } else if let Some(tip) = menu.hint {
        rows.push(row(Style::Muted, format!("  ↳ {tip}")));
        footer = "  Enter 确认    Esc 返回    // 发送斜杠开头的正文".into();
    } else if prompt == "› " && hint.contains("Ctrl+D") && !input.iter().all(String::is_empty) {
        footer = "  Enter 发送    Ctrl+J 换行    Tab 补全    Esc 取消".into();
    } else if prompt == "› " && hint.contains("Ctrl+D") && input.iter().all(String::is_empty) {
        let suggested = UI.with(|state| {
            let s = state.borrow();
            if !s.ready {
                "/provider 配置模型"
            } else if s.plan {
                "/plan off 退出计划"
            } else if s.attached {
                "/image clear 清除附图"
            } else if s.transcript.is_empty() {
                "/help 帮助"
            } else {
                "/next 下一步"
            }
        });
        footer = paired(hint, suggested, width);
    }
    let border = "─".repeat(w.saturating_sub(3) as usize);
    rows.push(row(Style::Focus, format!("╭{border}╮")));
    let height = rows.len();
    let prefix = fit(prompt, w.saturating_sub(7) as usize);
    for (i, text) in input.iter().enumerate() {
        let label = if i == 0 {
            prefix.clone()
        } else {
            " ".repeat(prefix.width())
        };
        let field = row(Style::Focus, "│ ").then(Style::Brand, &label);
        let content = if prompt == "› " && input.len() == 1 && text.is_empty() {
            let tip = UI.with(|state| {
                let s = state.borrow();
                if !s.ready {
                    "输入 /provider 添加供应商"
                } else if s.plan {
                    "输入任务，先生成计划"
                } else if s.attached {
                    "输入你想了解的图片内容"
                } else {
                    "输入任务   / 查看命令"
                }
            });
            // Keep the caret on a single-width blank, even for a CJK placeholder.
            field.then(
                Style::Muted,
                &format!(" {}", fit(tip, width.saturating_sub(label.width() + 3))),
            )
        } else {
            field.then(Style::Plain, text)
        };
        let space = w.saturating_sub(2) as usize;
        let padding = " ".repeat(space.saturating_sub(content.1.width()));
        rows.push(content.then(Style::Focus, &format!("{padding}│")));
    }
    rows.push(row(Style::Focus, format!("╰{border}╯")));
    rows.push(row(Style::Muted, footer));
    draw(Panel {
        rows,
        cursor: Some((2 + prefix.width() + cursor.1 as usize, height + cursor.0)),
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
                rule(),
                row(Style::Title, prompt),
                row(Style::Muted, "  Enter 保存 · Ctrl+U 清空 · Esc 取消"),
            ],
            cursor: Some((prompt.width(), 1)),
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
        let screen = Screen {
            folder: "~/项目".into(),
            mode: "严格授权".into(),
            model: "qwen3".into(),
            ..Default::default()
        };
        let header = screen.masthead(80, true);
        assert_eq!(header.len(), 3);
        for (line, text) in header.iter().zip(["WorldBase", "~/项目", "qwen3"]) {
            assert_eq!(line.1.split_once(text).unwrap().0.width(), 16);
            assert!(line.1.width() <= 80);
        }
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
