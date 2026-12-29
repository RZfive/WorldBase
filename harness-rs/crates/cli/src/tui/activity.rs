//! Single-row activity indicator. Reuse the input tick and the welcome sky's
//! palette; an animation tick never needs to lay out the transcript.
use super::{color, input_field, row, rule, Panel, Row, Screen, Style, FIELD, UI};
use crate::terminal::steering::Steering;
use anyhow::Result;
use crossterm::{
    cursor::{MoveTo, RestorePosition, SavePosition, Show},
    queue,
    terminal::{self, Clear, ClearType},
};
use std::io::{self, Write};
use unicode_width::UnicodeWidthStr;

// Below this width the single-cell emblem leaves room for the stop key.
const FULL_WIDTH: usize = 38;
const BADGE: usize = 11;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Activity {
    Thinking,
    Tools(usize),
    Replying,
}

impl Activity {
    fn label(self) -> &'static str {
        match self {
            Self::Thinking => "思考中",
            Self::Tools(_) => "调用工具",
            Self::Replying => "生成回复",
        }
    }

    fn core(self) -> (Style, char) {
        match self {
            Self::Thinking => (Style::Action, '◉'),
            Self::Tools(_) => (Style::Star, '◈'),
            Self::Replying => (Style::Halo, '✦'),
        }
    }

    fn icon(self, step: usize) -> [(Style, char); BADGE] {
        use Style::*;
        match self {
            Self::Thinking => {
                // A gold star crosses the near side of the ring. Its return
                // behind the planet is dimmer, with the core occluding it.
                let phase = step % 20;
                let front = phase <= 10;
                let head = if front { phase } else { 20 - phase };
                let mut cells =
                    ['⢀', '⡤', '⠒', '⠉', '⠁', '◉', '⢀', '⣀', '⠤', '⠒', '⠁'].map(|ch| (Focus, ch));
                cells[5] = self.core();
                for (x, cell) in cells.iter_mut().enumerate() {
                    let distance = x.abs_diff(head);
                    if x != 5 && distance <= 2 {
                        cell.0 = if front { Star } else { Violet };
                    }
                }
                if front {
                    cells[head] = (Star, '✦');
                } else if head != 5 {
                    cells[head] = (Halo, '✧');
                }
                cells
            }
            Self::Tools(_) => {
                // Two pulses travel along the same rails and lock together.
                let phase = step % 8;
                let mut cells = [(Twilight, '·'); 11];
                for x in 0..5 {
                    let (left, right, tint) = match phase.checked_sub(x) {
                        Some(0) => ('›', '‹', Star),
                        Some(1) => ('─', '─', Peach),
                        Some(2) => ('─', '─', Violet),
                        _ => ('·', '·', Twilight),
                    };
                    cells[x] = (tint, left);
                    cells[10 - x] = (tint, right);
                }
                cells[5] = match phase {
                    5 => (Ice, '✦'),
                    6 => (Star, '◆'),
                    _ => self.core(),
                };
                cells
            }
            Self::Replying => {
                // A writing star sweeps a curling trail from left to right.
                const WAVE: [char; 11] = ['⣀', '⠤', '⠒', '⠉', '⠑', '⠢', '⢄', '⣀', '⠤', '⠔', '⠊'];
                std::array::from_fn(|x| match (step + 11 - x) % 11 {
                    0 => (Ice, '✦'),
                    1 => (Action, '•'),
                    2..=3 => (Action, WAVE[x]),
                    4..=5 => (Brand, WAVE[x]),
                    6..=7 => (Focus, WAVE[x]),
                    _ => (Twilight, '·'),
                })
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Inline,
    Ready,
    Writing,
    Revising,
}

impl Mode {
    fn keys(self, space: usize) -> &'static str {
        let hints: &[&str] = match self {
            Self::Inline => &["Tab 补充指令    Esc 停止", "Esc 停止"],
            Self::Ready => &[
                "Enter 立即补充    Tab 排队    Esc 停止",
                "Enter 补充  Tab 排队  Esc 停止",
                "↵补充 Tab排队 Esc停止",
                "↵补充 Tab排队",
                "Esc 停止",
            ],
            Self::Writing => &[
                "Enter 立即补充    Tab 排队    Esc 取消",
                "Enter 补充  Tab 排队  Esc 取消",
                "↵补充 Tab排队 Esc取消",
                "↵补充 Tab排队",
                "Esc 取消",
            ],
            Self::Revising => &[
                "Enter 保存    Ctrl+D 撤回    Esc 取消",
                "Enter 保存  Ctrl+D 撤回",
                "↵保存 ^D撤回",
                "↵保存",
            ],
        };
        hints
            .iter()
            .copied()
            .find(|s| s.width() <= space)
            .unwrap_or("")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Stamp {
    activity: Activity,
    seconds: u128,
    step: usize,
    mode: Mode,
}

impl Stamp {
    fn at(activity: Activity, ms: u128, width: usize) -> Self {
        Self::new(activity, ms, width >= FULL_WIDTH && super::motion_enabled())
    }

    fn new(activity: Activity, ms: u128, animate: bool) -> Self {
        Self {
            activity,
            seconds: ms / 1000,
            step: if animate { (ms / 130) as usize } else { 0 },
            mode: Mode::Ready,
        }
    }

    fn badge(self, mut line: Row, width: usize) -> Row {
        if width < FULL_WIDTH {
            let (style, ch) = self.activity.core();
            return line.then(style, &ch.to_string());
        }
        // Keep the animated core on smaller screens without crowding out
        // either send option. The badge width stays fixed between frames.
        let crop = if width < 58 && self.mode != Mode::Inline {
            3
        } else {
            0
        };
        let mut last = Style::Plain;
        for &(style, ch) in &self.activity.icon(self.step)[crop..BADGE - crop] {
            if style != last {
                line = line.then(style, "");
                last = style;
            }
            line.1.push(ch);
        }
        line
    }

    fn status(self, width: usize) -> Row {
        let label = self.activity.label();
        if width < 17 {
            return row(Style::Title, format!("  {label}"));
        }
        let mut line = self
            .badge(row(Style::Plain, "  "), width)
            .then(Style::Title, &format!("  {label}"));
        if width >= 48 || self.mode == Mode::Inline {
            line = line.then(
                Style::Muted,
                &format!("{}{}s", " ".repeat(10 - label.width()), self.seconds),
            );
        }
        let space = width.saturating_sub(line.1.width() + 2);
        let keys = self.mode.keys(space);
        if let Activity::Tools(n) = self.activity {
            if n > 1 {
                let count = format!("   {n} 项并行");
                if space >= count.width() + keys.width() {
                    line = line.then(Style::Star, &count);
                }
            }
        }
        line.right(Style::Muted, keys, width)
    }
}

/// A terminal using its native scrollback has no reserved status row.
/// Remove the temporary line before printing an answer or a tool message.
#[derive(Default)]
pub(crate) struct InlineIndicator {
    last: Option<(usize, Stamp)>,
}

impl InlineIndicator {
    pub fn clear(&mut self) {
        if self.last.take().is_some() {
            eprint!("\r\x1b[2K");
        }
    }

    pub fn update(&mut self, ms: u128, activity: Activity) -> io::Result<()> {
        let width = usize::from(terminal::size().unwrap_or((80, 24)).0.saturating_sub(3));
        let mut stamp = Stamp::at(activity, ms, width);
        stamp.mode = Mode::Inline;
        if self.last != Some((width, stamp)) {
            let mut bytes = b"\r\x1b[2K".to_vec();
            stamp.status(width).write(&mut bytes, width, color())?;
            io::stderr().write_all(&bytes)?;
            self.last = Some((width, stamp));
        }
        Ok(())
    }
}

impl Screen {
    // Any transcript edit, menu, prompt, scroll or resize invalidates this
    // path. While editing, keep the terminal caret on the last row.
    fn update_activity(
        &mut self,
        stamp: Stamp,
        size: (u16, u16),
        out: &mut impl Write,
        colors: bool,
    ) -> io::Result<bool> {
        let Some(old) = self.last_busy else {
            return Ok(false);
        };
        if size != self.size
            || size.0 < 14
            || size.1 < 5
            || self.previous.len() != usize::from(size.1)
        {
            return Ok(false);
        }
        if old == stamp {
            return Ok(true);
        }
        let width = usize::from(size.0 - 3);
        let y = size.1 - 3;
        let line = stamp.status(width);
        queue!(out, SavePosition)?;
        if old.activity == stamp.activity && old.seconds == stamp.seconds && old.mode == stamp.mode
        {
            queue!(out, MoveTo(2, y))?;
            stamp
                .badge(Row::default(), width)
                .write(out, BADGE, colors)?;
        } else {
            queue!(out, MoveTo(0, y), Clear(ClearType::CurrentLine))?;
            line.write(out, width, colors)?;
        }
        queue!(out, RestorePosition)?;
        self.previous[usize::from(y)] = line;
        self.last_busy = Some(stamp);
        Ok(true)
    }
}

fn followup(steering: &Steering, width: usize) -> (Row, usize) {
    let (text, col) = steering
        .preview(width.saturating_sub(FIELD.width()))
        .unwrap_or_default();
    let tip = if text.is_empty() {
        Some(if steering.selected().is_some() {
            "输入新内容，Ctrl+D 撤回"
        } else {
            "直接输入补充指令…"
        })
    } else {
        None
    };
    (input_field("", &text, tip), FIELD.width() + col)
}

fn queue_row(steering: &Steering, width: usize) -> Option<Row> {
    let queue = steering.queued();
    let index = steering.selected().unwrap_or(0);
    let item = queue.get(index)?;
    let (label, keys, style) = if steering.selected().is_some() {
        (
            format!("  编辑 {}/{}   ", index + 1, queue.len()),
            "↑↓ 选择",
            Style::Star,
        )
    } else {
        (
            format!("  已排队 {}   ", queue.len()),
            "↑ 编辑",
            Style::Brand,
        )
    };
    let room = width.saturating_sub(label.width() + keys.width() + 2);
    let preview = crate::terminal::compact(item, room.saturating_sub(1));
    Some(
        row(style, label)
            .then(Style::Muted, &preview)
            .right(Style::Muted, keys, width),
    )
}

// Only the rows above the rule depend on the task state. The prompt and
// insertion column match the idle editor, even when a queue item is selected.
fn composer(steering: &Steering, width: usize, status: Row, paused: bool) -> Panel {
    let mut rows = Vec::with_capacity(4);
    if let Some(summary) = queue_row(steering, width) {
        rows.push(summary);
    }
    rows.push(status);
    rows.push(rule(width, true));
    let (field, x) = if paused && steering.selected().is_none() {
        (input_field("", "", Some("确认后继续发送")), FIELD.width())
    } else {
        followup(steering, width)
    };
    let cursor = Some((x, rows.len()));
    rows.push(field);
    Panel {
        busy: true,
        rows,
        cursor,
        ..Panel::default()
    }
}

pub(crate) fn pending(steering: &Steering, paused: bool) -> Result<()> {
    let width = usize::from(terminal::size().unwrap_or((80, 24)).0.saturating_sub(3));
    let label = if paused {
        "  队列已暂停"
    } else {
        "  本轮已结束"
    };
    let keys = if steering.selected().is_some() {
        Mode::Revising.keys(width.saturating_sub(label.width() + 2))
    } else if width >= 50 {
        "Enter 继续    ↑ 编辑    Esc 清空队列"
    } else {
        "↵继续  ↑编辑  Esc清空"
    };
    let status = row(Style::Star, label).right(Style::Muted, keys, width);
    super::draw(composer(steering, width, status, paused))
}

pub(crate) fn busy(ms: u128, activity: Activity, steering: &mut Steering) -> Result<()> {
    let size = terminal::size().unwrap_or((80, 24));
    let width = usize::from(size.0.saturating_sub(3));
    let mut stamp = Stamp::at(activity, ms, width);
    stamp.mode = if steering.selected().is_some() {
        Mode::Revising
    } else if steering.editing() {
        Mode::Writing
    } else {
        Mode::Ready
    };
    let changed = steering.changed();
    UI.with(|state| {
        let mut s = state.borrow_mut();
        let mut bytes = Vec::new();
        if !steering.queue_changed() && s.update_activity(stamp, size, &mut bytes, color())? {
            if changed {
                let (field, caret) = followup(steering, width);
                let y = size.1 - 1;
                let old = &mut s.previous[usize::from(y)];
                if old != &field {
                    queue!(bytes, MoveTo(0, y), Clear(ClearType::CurrentLine))?;
                    field.write(&mut bytes, width, color())?;
                    *old = field;
                }
                queue!(bytes, MoveTo(caret as u16, y), Show)?;
            }
            if !bytes.is_empty() {
                io::stderr().write_all(&bytes)?;
            }
            return Ok(());
        }
        s.draw(composer(steering, width, stamp.status(width), false))?;
        s.last_busy = Some(stamp);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use unicode_width::UnicodeWidthChar;
    use Activity::*;

    #[test]
    fn phases_have_distinct_loops_and_keep_the_clock_stationary() {
        let mut icons = std::collections::BTreeSet::new();
        for (activity, period) in [(Thinking, 20), (Tools(2), 8), (Replying, 11)] {
            let mut frames = std::collections::BTreeSet::new();
            for step in 0..period {
                let icon = activity.icon(step);
                assert!(icon.iter().all(|(_, c)| c.width() == Some(1)));
                assert_eq!(activity.icon(step + period), icon);
                frames.insert(icon.map(|(_, ch)| ch));
            }
            assert!(frames.len() >= period - 1);
            assert!(icons.insert(frames));
            let line = Stamp::new(activity, 495, true).status(80);
            let (before, _) = line.1.split_once("0s").unwrap();
            assert_eq!(before.width(), 25);
            assert_eq!(line.1.width(), 80);
            assert!(line.1.ends_with("Esc 停止"));
            assert_eq!(line.1.contains("2 项并行"), activity == Tools(2));
            for width in 10..100 {
                let status = Stamp::new(activity, 1100, false).status(width);
                assert!(status.1.width() <= width, "{width} {status:?}");
                assert!(status.1.contains(activity.label()));
            }
        }
    }

    #[test]
    fn steady_ticks_touch_only_the_badge_and_keep_the_cache_in_sync() {
        let mut screen = Screen {
            size: (100, 24),
            previous: vec![Row::default(); 24],
            last_busy: Some(Stamp::new(Thinking, 0, true)),
            ..Default::default()
        };
        let mut bytes = vec![];
        for stage in [Thinking, Tools(2), Tools(1), Thinking, Replying] {
            let first = Stamp::new(stage, 130, true);
            screen
                .update_activity(first, (100, 24), &mut bytes, true)
                .unwrap();
            assert_eq!(screen.previous[21], first.status(97));
            bytes.clear();
            let next = Stamp::new(stage, 260, true);
            assert!(screen
                .update_activity(next, (100, 24), &mut bytes, true)
                .unwrap());
            assert!(bytes.starts_with(b"\x1b7\x1b[22;3H"));
            assert!(bytes.len() < 200);
            assert!(!String::from_utf8_lossy(&bytes).contains(stage.label()));
            assert_eq!(screen.previous[21], next.status(97));
            bytes.clear();
            assert!(screen
                .update_activity(next, (100, 24), &mut bytes, true)
                .unwrap());
            assert!(!screen
                .update_activity(next, (40, 12), &mut bytes, true)
                .unwrap());
            assert!(bytes.is_empty());
        }
        screen.push(Style::Plain, "新消息");
        assert!(!screen
            .update_activity(Stamp::new(Replying, 390, true), (100, 24), &mut bytes, true)
            .unwrap());
    }

    #[test]
    fn reduced_motion_changes_only_on_a_new_second_or_phase() {
        let stamp = |stage, ms| Stamp::new(stage, ms, false);
        for stage in [Thinking, Tools(1), Replying] {
            assert_eq!(stamp(stage, 0), stamp(stage, 999));
            assert_ne!(stamp(stage, 999), stamp(stage, 1000));
            assert_eq!(
                stamp(stage, 0).badge(Row::default(), 80),
                stamp(stage, 1000).badge(Row::default(), 80)
            );
        }
        assert_ne!(stamp(Thinking, 0), stamp(Replying, 0));
    }

    #[test]
    fn queue_and_status_never_shift_the_input_or_hide_the_choice() {
        use crossterm::event::{Event, KeyCode};
        let mut s = Steering::default();
        for width in 29..145 {
            for stage in [Thinking, Tools(4), Replying] {
                let mut stamp = Stamp::new(stage, 12000, true);
                for mode in [Mode::Ready, Mode::Writing, Mode::Revising] {
                    stamp.mode = mode;
                    let text = stamp.status(width).1;
                    assert!(text.width() <= width, "{width}: {text}");
                    let labels = if mode == Mode::Revising {
                        ["保存", "撤回"]
                    } else {
                        ["补充", "排队"]
                    };
                    assert!(labels.iter().all(|l| text.contains(l)), "{width}: {text}");
                }
            }
        }
        let mut screen = Screen::default();
        screen.push(Style::User, "测试");
        for event in [
            Event::Paste("排队内容".into()),
            Event::Key(KeyCode::Tab.into()),
            Event::Key(KeyCode::Up.into()),
            Event::Key(KeyCode::Esc.into()),
        ] {
            s.input(event, 12);
            let status = Stamp::new(Thinking, 0, true).status(40);
            let panel = composer(&s, 40, status, false);
            let (rows, caret) = screen.compose(panel, 42, 12);
            assert!(rows[9].1.contains("思考中"));
            assert_eq!(rows[10], rule(40, true));
            assert!(rows[11].1.starts_with(FIELD));
            assert_eq!(caret, Some((if s.editing() { 12 } else { 4 }, 11)));
        }
    }

    #[test]
    fn editing_preserves_the_caret_and_the_last_row_between_ticks() {
        let mut draft = Steering::default();
        let (idle, caret) = followup(&draft, 80);
        assert!(idle.1.contains("直接输入补充指令"));
        assert_eq!(caret, 4);
        draft.input(crossterm::event::Event::Paste("只读".into()), 24);
        let (field, caret) = followup(&draft, 80);
        assert_eq!(field.1, "  ▌ 只读");
        assert_eq!(caret, field.1.width());
        let mut stamp = Stamp::new(Replying, 0, true);
        stamp.mode = Mode::Writing;
        for width in [36, 42, 80] {
            let status = stamp.status(width);
            assert!(status.1.contains("补充") && status.1.contains("排队"));
            assert!(status.1.width() <= width);
        }
        let mut screen = Screen {
            size: (83, 24),
            previous: vec![Row::default(); 24],
            last_busy: Some(stamp),
            ..Default::default()
        };
        screen.previous[23] = field.clone();
        let mut bytes = vec![];
        stamp.step = 1;
        assert!(screen
            .update_activity(stamp, (83, 24), &mut bytes, true)
            .unwrap());
        assert_eq!(screen.previous[23], field);
        assert!(!String::from_utf8_lossy(&bytes).contains("只读"));
        bytes.clear();
        assert!(screen
            .update_activity(stamp, (83, 24), &mut bytes, true)
            .unwrap());
        assert!(bytes.is_empty());
    }
}
