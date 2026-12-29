//! Inline terminal editor. Keep the native scrollback, including after exit.
//! Only the editor's own rows are erased. Never print untrusted terminal codes.
mod picker;
pub(crate) mod steering;
pub use picker::Picker;

use crate::{
    commands::{Command, Menu},
    tui,
};
use anyhow::Result;
use crossterm::{
    cursor::{MoveToColumn, MoveUp},
    event::{
        self, DisableBracketedPaste, EnableBracketedPaste, Event, KeyCode, KeyEvent, KeyEventKind,
        KeyModifiers as Mod, MouseButton, MouseEventKind,
    },
    execute, queue,
    terminal::{self, Clear, ClearType},
};
use std::io::{self, IsTerminal, Write};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

pub fn clean(text: &str) -> String {
    text.chars()
        .filter(|c| {
            matches!(c, '\n' | '\t')
                || (!c.is_control()
                    && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        })
        .collect()
}

pub fn compact(text: &str, max: usize) -> String {
    let mut result = String::new();
    let mut width = 0;
    for g in text.graphemes(true) {
        let g = if g.contains(char::is_control) { " " } else { g };
        width += g.width();
        if width > max {
            result.push('…');
            break;
        }
        result.push_str(g)
    }
    clean(&result)
}

pub fn is_tty() -> bool {
    io::stdout().is_terminal()
        && io::stdin().is_terminal()
        && io::stderr().is_terminal()
        && std::env::var("TERM").as_deref() != Ok("dumb")
}

pub fn color() -> bool {
    io::stderr().is_terminal()
        && std::env::var_os("NO_COLOR").is_none()
        && std::env::var("TERM").as_deref() != Ok("dumb")
}

fn paint(value: &str, style: &str) -> String {
    if color() {
        format!("\x1b[{style}m{value}\x1b[0m")
    } else {
        value.into()
    }
}
pub fn accent(text: &str) -> String {
    paint(text, "1;36")
}
pub fn dim(text: &str) -> String {
    paint(text, "2")
}

pub struct Raw;
impl Raw {
    pub fn enter() -> Result<Self> {
        terminal::enable_raw_mode()?;
        let guard = Self;
        execute!(io::stderr(), EnableBracketedPaste)?;
        Ok(guard)
    }
}
impl Drop for Raw {
    fn drop(&mut self) {
        let _ = execute!(io::stderr(), DisableBracketedPaste);
        let _ = terminal::disable_raw_mode();
    }
}

// crossterm enables motion reports together with wheel and click events.
// They should never trigger a layout, a redraw or a scan of the transcript.
pub(super) fn motion(event: &Event) -> bool {
    matches!(event, Event::Mouse(m) if matches!(m.kind, MouseEventKind::Moved | MouseEventKind::Up(_)))
}

pub(super) fn read_event() -> Result<Event> {
    loop {
        let input = event::read()?;
        if !motion(&input) {
            return Ok(input);
        }
    }
}

/// Drain a bounded batch of pointer reports so they cannot queue seconds
/// of latency ahead of a cancellation while a response is streaming.
pub fn poll_input() -> Result<Option<Event>> {
    for _ in 0..64 {
        if !event::poll(std::time::Duration::ZERO)? {
            break;
        }
        let input = event::read()?;
        if !motion(&input) {
            return Ok(Some(input));
        }
    }
    Ok(None)
}

pub fn ctrl(key: &KeyEvent, c: char) -> bool {
    key.modifiers.contains(Mod::CONTROL) && key.code == KeyCode::Char(c)
}

#[derive(Default)]
struct Buffer {
    text: String,
    cursor: usize,
}
impl Buffer {
    fn set(&mut self, s: &str) {
        self.text = s.to_owned();
        self.cursor = s.len();
    }
    fn insert(&mut self, s: &str) {
        self.text.insert_str(self.cursor, s);
        self.cursor += s.len();
    }
    fn prev(&self) -> usize {
        self.text[..self.cursor]
            .grapheme_indices(true)
            .next_back()
            .map_or(0, |(i, _)| i)
    }
    fn next(&self) -> usize {
        self.cursor
            + self.text[self.cursor..]
                .graphemes(true)
                .next()
                .map_or(0, str::len)
    }
    fn key(&mut self, k: KeyEvent) {
        match k.code {
            KeyCode::Left => self.cursor = self.prev(),
            KeyCode::Right => self.cursor = self.next(),
            KeyCode::Backspace => {
                let prev = self.prev();
                self.text.drain(prev..self.cursor);
                self.cursor = prev;
            }
            KeyCode::Delete => {
                self.text.drain(self.cursor..self.next());
            }
            KeyCode::Home => self.cursor = 0,
            KeyCode::End => self.cursor = self.text.len(),
            KeyCode::Char(_) if ctrl(&k, 'a') => self.cursor = 0,
            KeyCode::Char(_) if ctrl(&k, 'e') => self.cursor = self.text.len(),
            KeyCode::Char(_) if ctrl(&k, 'u') => {
                self.text.drain(..self.cursor);
                self.cursor = 0;
            }
            KeyCode::Char(_) if ctrl(&k, 'k') => self.text.truncate(self.cursor),
            KeyCode::Char(_) if ctrl(&k, 'w') => {
                let prefix = self.text[..self.cursor].trim_end();
                let cut = prefix.trim_end_matches(|c: char| !c.is_whitespace()).len();
                self.text.drain(cut..self.cursor);
                self.cursor = cut;
            }
            KeyCode::Char(_) if ctrl(&k, 'j') => self.insert("\n"),
            KeyCode::Char(c)
                if !k.modifiers.intersects(Mod::CONTROL | Mod::ALT) && !c.is_control() =>
            {
                self.insert(&c.to_string())
            }
            _ => {}
        }
    }

    // Wrap by terminal cells, never by bytes. Keep the active line in view
    // on narrow terminals and when pasting a large block.
    fn view(&self, width: usize, height: usize) -> (Vec<String>, usize, u16) {
        let width = width.max(2);
        let mut rows = vec![String::new()];
        let mut col = 0;
        let mut cursor = (0, 0);
        for (i, g) in self.text.grapheme_indices(true) {
            let g = if g == "\t" { " " } else { g };
            if col + g.width() > width && g != "\n" {
                rows.push(String::new());
                col = 0;
            }
            if i <= self.cursor {
                cursor = (rows.len() - 1, col as u16);
            }
            if g == "\n" {
                rows.push(String::new());
                col = 0;
            } else {
                rows.last_mut().unwrap().push_str(g);
                col += g.width();
            }
        }
        if self.cursor == self.text.len() {
            cursor = (rows.len() - 1, col as u16);
        }
        let start = (cursor.0 + 1).saturating_sub(height.max(1));
        rows.truncate(start + height.max(1));
        rows.drain(..start);
        (rows, cursor.0 - start, cursor.1)
    }

    fn paths(&self, root: &std::path::Path) -> Option<(usize, Vec<String>)> {
        let start = self.text[..self.cursor].rfind('@')?;
        if start != 0 && !self.text[..start].ends_with(char::is_whitespace) {
            return None;
        }
        let prefix = &self.text[start + 1..self.cursor];
        if prefix.contains('\n') {
            return None;
        }
        let (base, part) = prefix.split_at(prefix.rfind('/').map_or(0, |pos| pos + 1));
        let folder = root.join(base).canonicalize().ok()?;
        if !folder.starts_with(root) {
            return None;
        }
        let mut items = Vec::new();
        for entry in std::fs::read_dir(folder).ok()?.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if !name.starts_with(part)
                || name.contains(char::is_control)
                || (name.starts_with('.') && !part.starts_with('.'))
            {
                continue;
            }
            let suffix = if entry.file_type().is_ok_and(|ty| ty.is_dir()) {
                "/"
            } else {
                ""
            };
            items.push(format!("@{base}{name}{suffix}"));
        }
        items.sort();
        Some((start, items))
    }
}

pub enum Input {
    Submit(String),
    Cancel,
    Exit,
}

#[derive(Default)]
pub struct Editor {
    draft: Option<Buffer>,
    history: Vec<String>,
    root: Option<std::path::PathBuf>,
}

impl Editor {
    pub fn for_workspace(root: &std::path::Path) -> Self {
        Self {
            root: Some(root.into()),
            ..Default::default()
        }
    }
    pub fn suggest(&mut self, text: &str) {
        if self.draft.is_none() {
            let mut line = Buffer::default();
            line.set(text);
            self.draft = Some(line);
        }
    }
    pub fn read(&mut self, prompt: &str, hint: &str, commands: &[Command]) -> Result<Input> {
        if !is_tty() {
            let mut s = String::new();
            if io::stdin().read_line(&mut s)? == 0 {
                return Ok(Input::Exit);
            }
            return Ok(Input::Submit(s.trim_end().to_owned()));
        }
        let mut raw = Raw::enter()?;
        let mut line = self.draft.take().unwrap_or_default();
        let fullscreen = tui::active();
        if fullscreen {
            if !commands.is_empty() {
                if let Some(text) = tui::take_followup() {
                    line.insert(&text);
                }
            }
            tui::prompt_ready();
        }
        let mut index = self.history.len();
        let mut saved = String::new();
        let mut selected: usize = 0;
        let mut err = io::stderr();
        let result = loop {
            let (w, h) = terminal::size().unwrap_or((80, 24));
            let width = usize::from(w.saturating_sub(if fullscreen { 5 } else { 3 }));
            let (rows, current, col) = line.view(
                width.saturating_sub(prompt.width()),
                usize::from(h.saturating_sub(if fullscreen { 8 } else { 3 })).clamp(1, 7),
            );
            let menu = Menu::search(commands, &line.text);
            let suggestions = &menu.items;
            let count = suggestions.len();
            if selected >= count {
                selected = 0;
            }
            if fullscreen {
                tui::editor(
                    prompt,
                    hint,
                    &rows,
                    (current, col),
                    &menu,
                    selected,
                    !commands.is_empty(),
                )?;
            } else {
                queue!(err, MoveToColumn(0), Clear(ClearType::FromCursorDown))?;
                for (pos, row) in rows.iter().enumerate() {
                    if pos == 0 {
                        write!(err, "{}", accent(prompt))?;
                    } else {
                        write!(err, "\r\n{}", " ".repeat(prompt.width()))?;
                    }
                    write!(err, "{}", clean(row))?;
                }
                let mut height = 0;
                if count > 0 {
                    let max = usize::from(h.saturating_sub(2)).min(6);
                    let start = selected.saturating_sub(max.saturating_sub(1));
                    for (i, cmd) in suggestions.iter().enumerate().skip(start).take(max) {
                        let (name, detail) = (cmd.name, cmd.label);
                        let item = compact(
                            &format!(
                                "{} {name:<14} {detail}",
                                if i == selected { "›" } else { " " }
                            ),
                            width,
                        );
                        write!(
                            err,
                            "\r\n{}",
                            if i == selected {
                                accent(&item)
                            } else {
                                dim(&item)
                            }
                        )?;
                        height += 1;
                    }
                } else if !hint.is_empty() && h > 2 {
                    write!(err, "\r\n{}", dim(&compact(hint, width)))?;
                    height = 1;
                }
                height += (rows.len() - 1 - current) as u16;
                if height > 0 {
                    queue!(err, MoveUp(height))?;
                }
                queue!(err, MoveToColumn(col + prompt.width() as u16))?;
                err.flush()?;
            }
            let event = if fullscreen && !commands.is_empty() {
                tui::editor_event()?
            } else {
                read_event()?
            };
            if fullscreen && !commands.is_empty() {
                if matches!(event, Event::Paste(_))
                    || matches!(event, Event::Key(k) if k.kind != KeyEventKind::Release
                        && matches!(k.code, KeyCode::Char(_) | KeyCode::Backspace | KeyCode::Delete
                            | KeyCode::Up | KeyCode::Down | KeyCode::Esc | KeyCode::Enter))
                {
                    tui::clear_feedback();
                }
                if let Event::Mouse(m) = event {
                    if m.kind == MouseEventKind::Down(MouseButton::Left) {
                        if let Some(cmd) = tui::control_at(m.column, m.row) {
                            if cmd == "/help" {
                                tui::shortcuts()?;
                                continue;
                            }
                            tui::keep_draft(&line.text);
                            self.draft = Some(line);
                            break Input::Submit(cmd.to_owned());
                        }
                    }
                }
                if count > 0 {
                    let page = h.saturating_sub(12).clamp(1, 7) as isize;
                    let offset = match event {
                        Event::Mouse(m) if m.kind == MouseEventKind::ScrollUp => -1,
                        Event::Mouse(m) if m.kind == MouseEventKind::ScrollDown => 1,
                        Event::Key(k)
                            if k.kind != KeyEventKind::Release && k.code == KeyCode::PageUp =>
                        {
                            -page
                        }
                        Event::Key(k)
                            if k.kind != KeyEventKind::Release && k.code == KeyCode::PageDown =>
                        {
                            page
                        }
                        _ => 0,
                    };
                    if offset != 0 {
                        selected = selected.saturating_add_signed(offset).min(count - 1);
                        continue;
                    }
                }
            }
            if fullscreen && tui::scroll(&event) {
                continue;
            }
            if !fullscreen && current > 0 {
                queue!(err, MoveUp(current as u16))?;
            }
            let k = match event {
                Event::Paste(s) => {
                    line.insert(&clean(&s.replace("\r\n", "\n").replace('\r', "\n")));
                    selected = 0;
                    continue;
                }
                Event::Key(k) if k.kind != KeyEventKind::Release => k,
                _ => continue,
            };
            if fullscreen && !commands.is_empty() {
                let action = if ctrl(&k, 'p') {
                    drop(raw);
                    let labels = commands
                        .iter()
                        .map(|cmd| format!("{:<15} {:<4} {}", cmd.name, cmd.alias, cmd.label))
                        .collect::<Vec<_>>();
                    let choice = choose("命令面板", &labels)?;
                    raw = Raw::enter()?;
                    if let Some(i) = choice {
                        Some(commands[i].name)
                    } else {
                        continue;
                    }
                } else if ctrl(&k, 'o') {
                    Some("/model")
                } else if ctrl(&k, 'g') {
                    Some("/provider")
                } else if ctrl(&k, 'n') {
                    Some("/new")
                } else if ctrl(&k, 't') {
                    Some("/resume")
                } else if let KeyCode::F(n @ 2..=5) = k.code {
                    Some(crate::commands::QUICK[usize::from(n - 2)])
                } else if k.code == KeyCode::F(1) {
                    tui::shortcuts()?;
                    continue;
                } else {
                    None
                };
                if let Some(command) = action {
                    if !line.text.is_empty() {
                        tui::keep_draft(&line.text);
                        self.draft = Some(line);
                    }
                    break Input::Submit(command.to_owned());
                }
            }
            match k.code {
                KeyCode::Esc
                    if !commands.is_empty()
                        && line.text.starts_with('/')
                        && !line.text.starts_with("//") =>
                {
                    if menu.sub {
                        line.set(
                            &line
                                .text
                                .split_whitespace()
                                .next()
                                .unwrap_or("/")
                                .to_owned(),
                        );
                    } else {
                        line.set("");
                    }
                    selected = 0;
                    if fullscreen {
                        tui::prompt_ready();
                    }
                }
                _ if ctrl(&k, 'c') || k.code == KeyCode::Esc => break Input::Cancel,
                _ if ctrl(&k, 'd') && line.text.is_empty() => break Input::Exit,
                KeyCode::Enter if k.modifiers.intersects(Mod::SHIFT | Mod::ALT) => {
                    line.insert("\n")
                }
                KeyCode::Enter if line.text.ends_with('\\') && line.cursor == line.text.len() => {
                    line.text.pop();
                    line.text.push('\n');
                }
                KeyCode::Enter => {
                    if count > 0 {
                        line.set(suggestions[selected].name)
                    }
                    break Input::Submit(line.text);
                }
                _ if ctrl(&k, 'r') && !self.history.is_empty() => {
                    if !fullscreen {
                        execute!(err, MoveToColumn(0), Clear(ClearType::FromCursorDown))?;
                    }
                    drop(raw);
                    let rows = self.history.iter().rev().cloned().collect::<Vec<_>>();
                    if let Some(i) = choose("搜索本次输入", &rows)? {
                        line.set(&rows[i]);
                    }
                    raw = Raw::enter()?;
                }
                KeyCode::Tab if count == 0 && self.root.is_some() => {
                    if let Some((start, items)) = line.paths(self.root.as_deref().unwrap()) {
                        if !fullscreen {
                            execute!(err, MoveToColumn(0), Clear(ClearType::FromCursorDown))?;
                        }
                        drop(raw);
                        let selected = if items.len() == 1 {
                            Some(0)
                        } else {
                            choose("引用工作区路径", &items)?
                        };
                        if let Some(i) = selected {
                            line.text.replace_range(start..line.cursor, &items[i]);
                            line.cursor = start + items[i].len();
                        }
                        raw = Raw::enter()?;
                    }
                }
                KeyCode::Tab if count > 0 => {
                    if matches!(suggestions[selected].name, "/model" | "/skill" | "/effort") {
                        break Input::Submit(suggestions[selected].name.to_owned());
                    }
                    line.set(&format!("{} ", suggestions[selected].name));
                    selected = 0;
                }
                KeyCode::Up | KeyCode::Down | KeyCode::BackTab if count > 0 => {
                    selected = (selected
                        + if k.code == KeyCode::Down {
                            1
                        } else {
                            count - 1
                        })
                        % count;
                }
                KeyCode::Up | KeyCode::Down => {
                    if index == self.history.len() {
                        saved.clone_from(&line.text)
                    }
                    if k.code == KeyCode::Up {
                        index = index.saturating_sub(1)
                    } else {
                        index = (index + 1).min(self.history.len())
                    }
                    line.set(self.history.get(index).unwrap_or(&saved));
                }
                _ => {
                    line.key(k);
                    selected = 0;
                }
            }
        };
        if !fullscreen {
            execute!(err, MoveToColumn(0), Clear(ClearType::FromCursorDown))?;
        }
        if let Input::Submit(text) = &result {
            if !commands.is_empty()
                && !text.is_empty()
                && !crate::commands::QUICK.contains(&text.as_str())
                && self.history.last() != Some(text)
            {
                if self.history.len() >= 100 {
                    self.history.remove(0);
                }
                self.history.push(text.to_owned());
            }
        }
        Ok(result)
    }
}

pub fn choose(title: &str, items: &[String]) -> Result<Option<usize>> {
    Picker::new(title, items).pick()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn movement_and_deletion_use_graphemes() {
        let mut b = Buffer::default();
        b.set("文a\u{301}🌍");
        b.key(KeyEvent::new(KeyCode::Left, Mod::NONE));
        b.key(KeyEvent::new(KeyCode::Backspace, Mod::NONE));
        assert_eq!(b.text, "文🌍");
        assert_eq!(b.view(30, 3).2, 2);
        b.insert("\n");
        assert_eq!(b.view(30, 3).0, ["文", "🌍"]);
        assert_eq!(b.view(3, 1).0, ["🌍"]);
    }
    #[test]
    fn pasted_controls_are_not_terminal_commands() {
        assert_eq!(clean("a\x1b[2J\n\x07b"), "a[2J\nb");
    }
}
