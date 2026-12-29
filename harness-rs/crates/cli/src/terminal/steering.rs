//! One editor and outbox per chain of foreground turns. A permission prompt
//! or an answer to ask_user always gets a separate, empty buffer.
use super::{clean, ctrl, Buffer, Event, KeyCode, KeyEventKind, Mod, MouseButton, MouseEventKind};
use std::collections::VecDeque;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Continue,
    Send,
    Stop,
}

#[derive(Default)]
pub(crate) struct Steering {
    line: Option<Buffer>,
    queue: VecDeque<String>,
    // Edit a copy in place. The unsent new message, including its cursor,
    // survives editing, cancelling, or withdrawing any queued message.
    revision: Option<(usize, Buffer)>,
    dirty: bool,
    queue_dirty: bool,
}

impl Steering {
    pub(crate) fn editing(&self) -> bool {
        self.line.is_some() || self.revision.is_some()
    }

    pub(crate) fn selected(&self) -> Option<usize> {
        self.revision.as_ref().map(|(index, _)| *index)
    }

    pub(crate) fn queued(&self) -> &VecDeque<String> {
        &self.queue
    }

    pub(crate) fn pop_next(&mut self) -> Option<String> {
        if self.revision.is_some() {
            return None;
        }
        self.queue_dirty = true;
        self.queue.pop_front()
    }

    pub(crate) fn queue_changed(&mut self) -> bool {
        std::mem::take(&mut self.queue_dirty)
    }

    pub(crate) fn changed(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    pub(crate) fn text(&self) -> Option<&str> {
        self.line.as_ref().map(|b| b.text.as_str())
    }

    pub(crate) fn take(&mut self) -> Option<String> {
        let line = self.line.take()?;
        self.dirty = true;
        Some(line.text)
    }

    fn edit(&mut self) -> &mut Buffer {
        self.dirty = true;
        if let Some((_, line)) = &mut self.revision {
            return line;
        }
        self.line.get_or_insert_with(Buffer::default)
    }

    fn select(&mut self, index: usize) {
        if let Some((current, line)) = &self.revision {
            // Never lose edits just because an arrow key repeated.
            if *current == index || self.queue[*current] != line.text {
                return;
            }
        }
        if let Some(text) = self.queue.get(index) {
            let mut line = Buffer::default();
            line.set(text);
            self.revision = Some((index, line));
            self.queue_dirty = true;
        }
    }

    pub(crate) fn close_revision(&mut self) {
        self.revision = None;
        self.queue_dirty = true;
    }

    pub(crate) fn input(&mut self, input: Event, height: u16) -> Action {
        match input {
            Event::Mouse(m)
                if m.kind == MouseEventKind::Down(MouseButton::Left)
                    && m.row.checked_add(4) == Some(height)
                    && height >= 6 =>
            {
                self.select(0);
            }
            Event::Mouse(m)
                if m.kind == MouseEventKind::Down(MouseButton::Left)
                    && m.row.checked_add(1) == Some(height) =>
            {
                self.edit();
            }
            Event::Paste(s) => {
                let text = clean(&s.replace("\r\n", "\n").replace('\r', "\n"));
                if !text.is_empty() {
                    self.edit().insert(&text);
                }
            }
            Event::Key(k) if k.kind != KeyEventKind::Release => match k.code {
                _ if ctrl(&k, 'c') => return Action::Stop,
                KeyCode::Up if !self.queue.is_empty() => {
                    self.select(
                        self.selected()
                            .unwrap_or(self.queue.len())
                            .saturating_sub(1),
                    );
                }
                KeyCode::Down => {
                    if let Some(index) = self.selected() {
                        self.select(index + 1);
                    }
                }
                KeyCode::Esc if self.revision.is_some() => self.close_revision(),
                _ if ctrl(&k, 'd') => {
                    if let Some(index) = self.selected() {
                        self.queue.remove(index);
                        self.close_revision();
                    }
                }
                KeyCode::Esc => {
                    if self.take().is_none() {
                        return Action::Stop;
                    }
                }
                KeyCode::Tab if self.revision.is_none() => {
                    if let Some(line) = self.line.take_if(|line| !line.text.trim().is_empty()) {
                        self.queue.push_back(line.text);
                        self.queue_dirty = true;
                    } else {
                        self.edit();
                    }
                }
                KeyCode::Enter if self.editing() => {
                    if k.modifiers.intersects(Mod::SHIFT | Mod::ALT) {
                        self.edit().insert("\n");
                    } else if let Some((index, line)) = &mut self.revision {
                        if !line.text.trim().is_empty() {
                            self.queue[*index] = std::mem::take(&mut line.text);
                            self.close_revision();
                        }
                    } else if self.text().is_some_and(|s| !s.trim().is_empty()) {
                        // Clear only after the server has accepted this correction.
                        return Action::Send;
                    } else {
                        self.take();
                    }
                }
                KeyCode::Char(c)
                    if !k.modifiers.intersects(Mod::CONTROL | Mod::ALT) && !c.is_control() =>
                {
                    self.edit().key(k);
                }
                _ if self.editing() => self.edit().key(k),
                _ => {}
            },
            _ => {}
        }
        Action::Continue
    }

    // Follow the caret horizontally in one row. Keep pasted newlines in the
    // actual request, and inspect only the visible part of a long draft.
    pub(crate) fn preview(&self, width: usize) -> Option<(String, usize)> {
        let line = self
            .revision
            .as_ref()
            .map(|(_, line)| line)
            .or(self.line.as_ref())?;
        fn visible(g: &str) -> &str {
            match g {
                "\n" => "↵",
                "\t" => " ",
                _ => g,
            }
        }
        let mut start = line.cursor;
        let mut caret = 0;
        for (i, g) in line.text[..line.cursor].grapheme_indices(true).rev() {
            let width_after = caret + visible(g).width();
            if width_after >= width {
                break;
            }
            caret = width_after;
            start = i;
        }
        let mut view = String::new();
        let mut col = 0;
        for g in line.text[start..].graphemes(true).map(visible) {
            col += g.width();
            if col > width {
                break;
            }
            view.push_str(g);
        }
        Some((view, caret))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyEvent, MouseEvent};

    fn key(code: KeyCode) -> Event {
        Event::Key(KeyEvent::new(code, Mod::NONE))
    }

    #[test]
    fn revisions_keep_fifo_order_and_leave_the_new_draft_and_caret_alone() {
        let mut s = Steering::default();
        for text in ["先读", "再写", "移除"] {
            s.input(Event::Paste(text.into()), 24);
            assert_eq!(s.input(key(KeyCode::Tab), 24), Action::Continue);
            assert!(!s.editing());
        }
        s.input(Event::Paste("新草稿".into()), 24);
        s.input(key(KeyCode::Left), 24);
        let draft = s.preview(30);
        s.input(key(KeyCode::Up), 24);
        assert_eq!(s.selected(), Some(2));
        s.input(
            Event::Key(KeyEvent::new(KeyCode::Char('d'), Mod::CONTROL)),
            24,
        );
        assert_eq!(s.preview(30), draft);
        s.input(key(KeyCode::Up), 24);
        s.input(key(KeyCode::Up), 24);
        assert_eq!(s.selected(), Some(0));
        s.input(Event::Paste("说明".into()), 24);
        s.input(key(KeyCode::Down), 24);
        assert_eq!(
            s.selected(),
            Some(0),
            "an arrow must not discard unsaved changes"
        );
        assert_eq!(s.pop_next(), None, "no dispatch while editing");
        assert_eq!(s.input(key(KeyCode::Enter), 24), Action::Continue);
        assert_eq!(s.preview(30), draft);
        assert_eq!(s.input(key(KeyCode::Enter), 24), Action::Send);
        assert_eq!(s.take().as_deref(), Some("新草稿"));
        assert_eq!(s.pop_next().as_deref(), Some("先读说明"));
        assert_eq!(s.pop_next().as_deref(), Some("再写"));
        assert_eq!(s.pop_next(), None);
    }

    #[test]
    fn empty_tab_focuses_and_empty_edits_cannot_erase_a_queued_message() {
        let mut s = Steering::default();
        s.input(key(KeyCode::Tab), 24);
        assert!(s.editing() && s.queued().is_empty());
        s.input(Event::Paste("/new 仅作为正文\n第二行".into()), 24);
        s.input(key(KeyCode::Tab), 24);
        s.input(key(KeyCode::Up), 24);
        s.input(
            Event::Key(KeyEvent::new(KeyCode::Char('u'), Mod::CONTROL)),
            24,
        );
        s.input(key(KeyCode::Enter), 24);
        assert_eq!(s.selected(), Some(0));
        assert_eq!(s.input(key(KeyCode::Esc), 24), Action::Continue);
        assert_eq!(s.pop_next().as_deref(), Some("/new 仅作为正文\n第二行"));
    }

    #[test]
    fn typing_starts_an_independent_edit_and_send_waits_for_ack() {
        let mut draft = Steering::default();
        assert!(!draft.changed());
        for c in "保留草稿".chars() {
            assert_eq!(draft.input(key(KeyCode::Char(c)), 20), Action::Continue);
        }
        assert!(draft.changed());
        assert!(!draft.changed());
        draft.input(key(KeyCode::Left), 20);
        draft.input(key(KeyCode::Backspace), 20);
        assert_eq!(draft.preview(5), Some(("保留".to_string(), 4)));
        assert_eq!(draft.input(key(KeyCode::Enter), 20), Action::Send);
        assert_eq!(draft.text(), Some("保留稿"));
        assert_eq!(draft.take().as_deref(), Some("保留稿"));
        assert!(!draft.editing());
    }

    #[test]
    fn only_the_last_row_focuses_and_escape_then_stops() {
        let mut draft = Steering::default();
        let click = |row| {
            Event::Mouse(MouseEvent {
                row,
                column: 6,
                kind: MouseEventKind::Down(MouseButton::Left),
                modifiers: Mod::NONE,
            })
        };
        draft.input(click(18), 20);
        assert!(!draft.editing());
        draft.input(click(19), 20);
        assert!(draft.editing());
        assert_eq!(draft.input(key(KeyCode::Esc), 20), Action::Continue);
        assert!(!draft.editing());
        assert_eq!(draft.input(key(KeyCode::Esc), 20), Action::Stop);
        draft.input(key(KeyCode::Tab), 20);
        assert_eq!(draft.input(key(KeyCode::Enter), 20), Action::Continue);
        assert!(!draft.editing());
    }

    #[test]
    fn paste_does_not_submit_or_split_graphemes_and_ctrl_c_keeps_draft() {
        let mut draft = Steering::default();
        let paste = Event::Paste("一\x1b\r\n🧑‍💻".into());
        assert_eq!(draft.input(paste, 24), Action::Continue);
        assert_eq!(draft.preview(4), Some(("↵🧑‍💻".to_owned(), 3)));
        let stop = Event::Key(KeyEvent::new(KeyCode::Char('c'), Mod::CONTROL));
        assert_eq!(draft.input(stop, 24), Action::Stop);
        assert_eq!(draft.take().as_deref(), Some("一\n🧑‍💻"));
    }
}
