//! One selection model for full-screen and scrollback terminals. Filtering
//! never changes option identities, including duplicate names on two routes.
use super::*;
use crossterm::event::{MouseButton, MouseEventKind};
use std::ops::Range;

pub struct Picker<'a> {
    pub title: &'a str,
    items: &'a [String],
    keys: Vec<String>,
    pub query: String,
    pub matches: Vec<usize>,
    pub focus: usize,
    current: Option<usize>,
    checks: Option<Vec<bool>>,
    changed: bool,
    click_selects: bool,
    pub name_width: usize,
    pub hint: &'a str,
}

impl<'a> Picker<'a> {
    pub fn new(title: &'a str, items: &'a [String]) -> Self {
        Self {
            title,
            items,
            keys: items.iter().map(|s| s.to_lowercase()).collect(),
            query: String::new(),
            matches: (0..items.len()).collect(),
            focus: 0,
            current: None,
            checks: None,
            changed: false,
            click_selects: false,
            name_width: items
                .iter()
                .filter_map(|s| s.split_once("  ·  "))
                .map(|(name, _)| name.trim_end().width())
                .max()
                .unwrap_or(0),
            hint: "",
        }
    }

    pub fn clickable(mut self) -> Self {
        self.click_selects = true;
        self
    }

    pub fn current(mut self, index: Option<usize>) -> Self {
        self.current = index.filter(|&i| i < self.items.len());
        self.focus = self.current.unwrap_or_default();
        self
    }

    pub fn hint(mut self, hint: &'a str) -> Self {
        self.hint = hint;
        self
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn multi(&self) -> bool {
        self.checks.is_some()
    }

    pub fn marked(&self) -> usize {
        self.checks
            .as_ref()
            .map_or(0, |v| v.iter().filter(|&&b| b).count())
    }

    pub fn visible(&self, max: usize) -> Range<usize> {
        let start = self
            .focus
            .saturating_sub(max / 2)
            .min(self.matches.len().saturating_sub(max));
        start..(start + max).min(self.matches.len())
    }

    pub fn item(&self, pos: usize) -> (&str, &str) {
        let index = self.matches[pos];
        let mark = if let Some(checks) = &self.checks {
            if checks[index] {
                "[✓] "
            } else {
                "[ ] "
            }
        } else if let Some(current) = self.current {
            if current == index {
                "✓ "
            } else {
                "  "
            }
        } else {
            ""
        };
        (mark, &self.items[index])
    }

    fn filter(&mut self) {
        let query = self.query.to_lowercase();
        self.matches.clear();
        self.matches.extend(
            self.keys
                .iter()
                .enumerate()
                .filter(|(_, key)| key.contains(&query))
                .map(|(i, _)| i),
        );
        self.focus = if query.is_empty() {
            self.current.unwrap_or(0)
        } else {
            0
        };
    }

    fn toggle(&mut self) {
        if let (Some(checks), Some(&i)) = (&mut self.checks, self.matches.get(self.focus)) {
            checks[i] = !checks[i];
            self.changed = true;
        }
    }

    fn inline(&self, out: &mut impl Write, max: usize, w: u16) -> Result<()> {
        let width = usize::from(w.saturating_sub(3));
        queue!(out, MoveToColumn(0), Clear(ClearType::FromCursorDown))?;
        let hint = if self.multi() {
            "空格勾选 · Enter 应用 · Esc 取消"
        } else {
            "↑↓ 选择 · 输入筛选 · Esc 取消"
        };
        write!(
            out,
            "{}",
            accent(&compact(
                &format!("{}  › {}   {hint}", self.title, self.query),
                width
            ))
        )?;
        for pos in self.visible(max) {
            let (mark, item) = self.item(pos);
            let line = compact(&format!("{mark}{item}"), width.saturating_sub(2));
            if pos == self.focus {
                write!(out, "\r\n{}", accent(&format!("› {line}")))?;
            } else {
                write!(out, "\r\n  {line}")?;
            }
        }
        if self.matches.is_empty() {
            write!(out, "\r\n{}", compact("  没有匹配项 · Ctrl+U 清空", width))?;
        }
        queue!(out, MoveUp(self.matches.len().clamp(1, max) as u16))?;
        out.flush()?;
        Ok(())
    }

    pub fn pick(mut self) -> Result<Option<usize>> {
        self.run()
    }

    pub fn check(mut self, initial: Vec<bool>) -> Result<Option<Vec<bool>>> {
        assert_eq!(initial.len(), self.items.len());
        self.checks = Some(initial);
        Ok(self.run()?.and(self.checks))
    }

    fn run(&mut self) -> Result<Option<usize>> {
        if self.items.is_empty() {
            return Ok(None);
        }
        if !is_tty() {
            for (i, item) in self.items.iter().enumerate() {
                println!("  {}  {}", i + 1, clean(item))
            }
            return Ok(None);
        }
        let _raw = Raw::enter()?;
        let fullscreen = tui::active();
        let mut err = io::stderr();
        let choice = loop {
            let (w, h) = terminal::size().unwrap_or((80, 24));
            let max = usize::from(h.saturating_sub(if fullscreen { 9 } else { 3 })).clamp(1, 9);
            let first = if fullscreen {
                tui::picker(self, max, w, h)?
            } else {
                self.inline(&mut err, max, w)?;
                0
            };
            let n = self.matches.len();
            let event = read_event()?;
            let k = match event {
                Event::Paste(text) => {
                    self.query
                        .push_str(&clean(&text).replace(['\n', '\t'], " "));
                    self.filter();
                    continue;
                }
                Event::Mouse(m) => {
                    match m.kind {
                        MouseEventKind::ScrollUp => self.focus = self.focus.saturating_sub(1),
                        MouseEventKind::ScrollDown if n > 0 => {
                            self.focus = (self.focus + 1).min(n - 1)
                        }
                        MouseEventKind::Down(MouseButton::Left) if fullscreen => {
                            let offset = usize::from(m.row).wrapping_sub(first);
                            if let Some(pos) = self.visible(max).nth(offset) {
                                self.focus = pos;
                                if self.multi() {
                                    self.toggle();
                                } else if self.click_selects {
                                    break Some(self.matches[pos]);
                                }
                            }
                        }
                        _ => {}
                    }
                    continue;
                }
                Event::Key(k) if k.kind != KeyEventKind::Release => k,
                _ => continue,
            };
            match k.code {
                _ if ctrl(&k, 'c') || ctrl(&k, 'd') || k.code == KeyCode::Esc => break None,
                _ if ctrl(&k, 'u') => {
                    self.query.clear();
                    self.filter();
                }
                _ if ctrl(&k, 'x') && self.multi() => {
                    self.checks.as_mut().unwrap().fill(false);
                    self.changed = true;
                }
                KeyCode::Up | KeyCode::BackTab if n > 0 => self.focus = (self.focus + n - 1) % n,
                KeyCode::Down | KeyCode::Tab if n > 0 => self.focus = (self.focus + 1) % n,
                KeyCode::Home => self.focus = 0,
                KeyCode::End => self.focus = n.saturating_sub(1),
                KeyCode::PageUp => self.focus = self.focus.saturating_sub(max),
                KeyCode::PageDown if n > 0 => self.focus = (self.focus + max).min(n - 1),
                KeyCode::Char(' ') if self.multi() => self.toggle(),
                KeyCode::Enter if n > 0 => {
                    if self.multi() && !self.changed {
                        self.toggle();
                    }
                    break Some(self.matches[self.focus]);
                }
                KeyCode::Backspace => {
                    if let Some((i, _)) = self.query.grapheme_indices(true).next_back() {
                        self.query.truncate(i);
                        self.filter();
                    }
                }
                KeyCode::Char(c)
                    if !k.modifiers.intersects(Mod::CONTROL | Mod::ALT) && !c.is_control() =>
                {
                    self.query.push(c);
                    self.filter();
                }
                _ => {}
            }
        };
        if !fullscreen {
            execute!(err, MoveToColumn(0), Clear(ClearType::FromCursorDown))?;
        }
        Ok(choice)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filtering_keeps_original_indices_and_selections() {
        let items = ["Alpha", "beta", "Alpha-2", "分析"].map(String::from);
        let mut p = Picker::new("test", &items).current(Some(1));
        p.checks = Some(vec![false, true, false, false]);
        p.query = "ALPHA".into();
        p.filter();
        assert_eq!(p.matches, [0, 2]);
        p.focus = 1;
        p.toggle();
        p.query = "析".into();
        p.filter();
        p.toggle();
        assert_eq!(p.marked(), 3);
        p.query = "unknown".into();
        p.filter();
        assert!(p.visible(2).is_empty());
        p.query.clear();
        p.filter();
        assert_eq!(p.focus, 1);
        assert_eq!(p.checks.unwrap(), [false, true, true, true]);
    }

    #[test]
    fn focused_option_is_always_visible() {
        for size in 1..40 {
            let items = vec![String::new(); size];
            let mut p = Picker::new("test", &items);
            for focus in 0..size {
                p.focus = focus;
                for max in 1..10 {
                    let window = p.visible(max);
                    assert!(window.contains(&focus));
                    assert_eq!(window.len(), size.min(max));
                    assert!(window.end <= size);
                }
            }
        }
    }
}
