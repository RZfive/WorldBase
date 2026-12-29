//! A 64×40 dot sky projected into a fixed 32×10 terminal rectangle. The
//! editor waits for input between ticks. Only changed cells go to the TTY.
use super::{row, Row, Style};
use crossterm::{
    cursor::{MoveTo, RestorePosition, SavePosition},
    event::{self, Event},
    queue,
};
use std::{
    f32::consts::{PI, TAU},
    io::{self, Write},
    sync::OnceLock,
    time::{Duration, Instant},
};

pub(super) const HEIGHT: usize = 10;
pub(super) const WIDTH: usize = 32;
const PERIOD: usize = 96;
const LOGO_PERIOD: usize = 16;
type Cell = (Style, char);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Target {
    Globe(u16, u16),
    Logo,
}

impl Target {
    pub(super) fn rows(self) -> std::ops::Range<usize> {
        match self {
            Self::Logo => 0..1,
            Self::Globe(_, y) => usize::from(y)..usize::from(y) + HEIGHT,
        }
    }

    fn timing(self, elapsed: Duration) -> (usize, Duration) {
        let (step_ms, period) = match self {
            Self::Globe(..) => (100, PERIOD),
            Self::Logo => (175, LOGO_PERIOD),
        };
        let ms = elapsed.as_millis();
        let phase = (ms / step_ms % period as u128) as usize;
        (
            phase,
            Duration::from_millis((step_ms - ms % step_ms) as u64),
        )
    }

    fn paint(self, out: &mut impl Write, old: usize, new: usize) -> io::Result<()> {
        match self {
            Self::Globe(x, y) => patch(out, (x, y), sky(old), sky(new)),
            Self::Logo => patch(out, (2, 0), &[satellite(old)], &[satellite(new)]),
        }
    }
}
const EMPTY: (Style, char) = (Style::Plain, ' ');
type Sky = [[Cell; WIDTH]; HEIGHT];

#[derive(Clone, Copy)]
struct Point(f32, f32);

impl Point {
    fn tilted(self) -> Self {
        Self(
            0.93 * self.0 + 0.368 * self.1,
            -0.368 * self.0 + 0.93 * self.1,
        )
    }

    fn outside(self) -> bool {
        (self.0 / 20.5).powi(2) + (self.1 / 17.5).powi(2) > 1.0
    }

    fn pixel(self) -> Option<(usize, usize)> {
        let x = (self.0 + 32.0).floor() as usize;
        let y = (self.1 + 20.0).floor() as usize;
        (self.0 >= -32.0 && self.1 >= -20.0 && x < WIDTH * 2 && y < HEIGHT * 4).then_some((x, y))
    }

    fn dot(self, sky: &mut Sky, color: Style) {
        const DOT: [[u32; 2]; 4] = [[1, 8], [2, 16], [4, 32], [64, 128]];
        if let Some((x, y)) = self.pixel() {
            let cell = &mut sky[y / 4][x / 2];
            let mask = if ('⠁'..='⣿').contains(&cell.1) {
                cell.1 as u32
            } else {
                0x2800
            };
            *cell = (color, char::from_u32(mask | DOT[y % 4][x % 2]).unwrap());
        }
    }

    fn star(self, sky: &mut Sky, color: Style, glyph: char) {
        if let Some((x, y)) = self.pixel() {
            sky[y / 4][x / 2] = (color, glyph);
        }
    }
}

fn sky_lights(sky: &mut Sky, tick: usize) {
    // Stagger the glints so that the whole background never pulses at once.
    for (x, y, delay) in [
        (0, 4, 21),
        (2, 2, 6),
        (6, 0, 34),
        (28, 8, 8),
        (31, 5, 13),
        (25, 0, 39),
        (23, 9, 3),
        (8, 9, 29),
        (29, 6, 44),
        (4, 3, 18),
    ] {
        sky[y][x] = match (tick + delay) % 48 {
            0..=2 => (Style::Ice, '✦'),
            3..=6 | 44.. => (Style::Star, '✧'),
            7..=13 | 38..=43 => (Style::Brand, '·'),
            14..=24 => (Style::Twilight, '⠂'),
            _ => EMPTY,
        };
    }
    // A fine meteor travels behind the globe once per loop.
    let age = tick as f32 - 17.0;
    for i in (0..16).rev() {
        let x = age * 1.65 - 32.0 - i as f32;
        let p = Point(x, x * 0.51 + 0.8);
        if !p.outside() {
            continue;
        }
        match i {
            0 => p.star(sky, Style::Halo, '✦'),
            1..=4 => p.dot(sky, Style::Brand),
            5..=9 => p.dot(sky, Style::Violet),
            _ if i % 2 == 0 => p.dot(sky, Style::Twilight),
            _ => {}
        }
    }
}

fn planet(sky: &mut Sky, turn: f32) {
    // Orthographic projection, tipped towards the viewer. One meridian
    // spacing per cycle makes the rotating wireframe loop seamlessly.
    let grid = |sky: &mut Sky, lat: f32, lon: f32| {
        let (y, radius) = lat.sin_cos();
        let (sin, cos) = lon.sin_cos();
        let z = radius * cos;
        if 0.96 * z + 0.28 * y < 0.0 {
            return;
        }
        let p = Point(radius * sin, 0.96 * y - 0.28 * z).tilted();
        let color = match p.1 {
            y if y < -0.45 => Style::Action,
            y if y < -0.05 => Style::Brand,
            y if y < 0.46 => Style::Focus,
            _ => Style::Violet,
        };
        Point(p.0 * 20.5, p.1 * 17.5).dot(sky, color);
    };
    for band in -2..=2 {
        for i in 0..160 {
            grid(sky, band as f32 * PI / 6.0, i as f32 * TAU / 160.0);
        }
    }
    for meridian in 0..8 {
        let lon = (meridian as f32 * TAU + turn) / 8.0;
        for i in -40..=40 {
            grid(sky, i as f32 * PI / 80.0, lon);
        }
    }
    for i in 0..180 {
        let a = i as f32 * TAU / 180.0;
        let lit = (a - turn).cos();
        let (y, x) = a.sin_cos();
        let color = if lit > 0.95 {
            Style::Ice
        } else if lit > 0.75 {
            Style::Halo
        } else if y < -0.3 {
            Style::Action
        } else if y > 0.5 {
            Style::Violet
        } else {
            Style::Brand
        };
        Point(20.5 * x, 17.5 * y).dot(sky, color);
        if lit > 0.78 {
            Point(21.4 * x, 18.2 * y).dot(sky, color);
        }
    }
}

fn ring(angle: f32) -> Option<Point> {
    let (y, x) = angle.sin_cos();
    let point = Point(30.8 * x, 6.0 * y).tilted();
    (y >= 0.0 || point.outside()).then_some(point)
}

fn frame(tick: usize) -> Sky {
    let tick = tick % PERIOD;
    let turn = tick as f32 * TAU / PERIOD as f32;
    let mut sky = [[EMPTY; WIDTH]; HEIGHT];
    sky_lights(&mut sky, tick);
    planet(&mut sky, turn);
    for i in 0..210 {
        let a = TAU * i as f32 / 210.0;
        if let Some(p) = ring(a) {
            let color = if a > PI { Style::Peach } else { Style::Star };
            p.dot(&mut sky, color);
        }
    }
    // The small satellite moves twice as fast on a different orbital plane.
    for i in (0..12).rev() {
        let (y, x) = (2.0 * turn - 0.25 - i as f32 * 0.055).sin_cos();
        let p = Point(23.0 * x - 5.0 * y, 10.0 * x + 10.0 * y);
        if y < 0.0 && !p.outside() {
            continue;
        }
        match i {
            0 => p.star(&mut sky, Style::Action, '✧'),
            1..=5 => p.dot(&mut sky, Style::Halo),
            _ => p.dot(&mut sky, Style::Focus),
        }
    }
    for i in (0..16).rev() {
        if let Some(p) = ring(2.73 - turn + i as f32 * 0.03) {
            match i {
                0 => p.star(&mut sky, Style::Ice, '✦'),
                1..=4 => p.dot(&mut sky, Style::Ice),
                5..=9 => p.dot(&mut sky, Style::Star),
                _ => p.dot(&mut sky, Style::Peach),
            }
        }
    }
    sky
}

// Lazily reuse the short loop. Keystrokes never regenerate the wireframe.
fn sky(tick: usize) -> &'static Sky {
    static FRAMES: [OnceLock<Sky>; PERIOD] = [const { OnceLock::new() }; PERIOD];
    FRAMES[tick % PERIOD].get_or_init(|| frame(tick))
}

// The same orbit in seven cells. A gold satellite crosses in front of the
// core and turns into an outline as it returns behind the planet.
fn satellite(tick: usize) -> [Cell; 7] {
    use Style::*;
    let phase = tick % LOGO_PERIOD;
    let (front, x) = match phase {
        0..=6 => (true, phase),
        7 => (false, 6),
        8..=13 => (false, 14 - phase),
        _ => (true, 0),
    };
    let mut cells = ['⢀', '⡤', '⠊', '◉', '⢀', '⠔', '⠁'].map(|ch| (Focus, ch));
    cells[3] = (Action, '◉');
    if phase == 15 || phase == 7 {
        cells[x] = (Brand, '·');
    } else if front {
        cells[x] = (Star, '✦');
        if x > 0 && x != 4 {
            cells[x - 1].0 = Halo;
        }
    } else if x != 3 {
        cells[x] = (Halo, '✧');
    } else {
        cells[3].0 = Ice;
    }
    cells
}

fn colored_row(cells: &[Cell], indent: usize) -> Row {
    let mut line = row(Style::Plain, " ".repeat(indent));
    let mut prev = Style::Plain;
    for &(color, glyph) in cells {
        if prev != color {
            line = line.then(color, "");
            prev = color;
        }
        line.1.push(glyph);
    }
    line
}

pub(super) fn logo() -> Row {
    colored_row(&satellite(0), 2).then(Style::Plain, " ")
}

pub(super) fn row_at(i: usize, indent: usize) -> Row {
    colored_row(&sky(0)[i], indent)
}

fn patch<const W: usize, const H: usize>(
    out: &mut impl Write,
    (left, top): (u16, u16),
    old: &[[Cell; W]; H],
    new: &[[Cell; W]; H],
) -> io::Result<()> {
    queue!(out, SavePosition)?;
    let mut style = Style::Plain;
    for y in 0..H {
        let mut next = None;
        for x in 0..W {
            if old[y][x] == new[y][x] {
                continue;
            }
            if next != Some(x) {
                queue!(out, MoveTo(left + x as u16, top + y as u16))?;
            }
            let (color, glyph) = new[y][x];
            if glyph != ' ' && color != style {
                write!(out, "\x1b[{}m", color.ansi())?;
                style = color;
            }
            write!(out, "{glyph}")?;
            next = Some(x + 1);
        }
    }
    write!(out, "\x1b[0m")?;
    queue!(out, RestorePosition)
}

pub(crate) fn editor_event() -> anyhow::Result<Event> {
    let (target, mut phase) = super::UI.with(|s| {
        let s = s.borrow();
        (s.orbit, s.phase)
    });
    let Some(target) = target.filter(|_| super::motion_enabled()) else {
        return crate::terminal::read_event();
    };
    // One clock for the whole session. No timer thread or full-screen
    // refresh, and each key can return without rewinding the animation.
    static START: OnceLock<Instant> = OnceLock::new();
    let start = START.get_or_init(Instant::now);
    let mut bytes = Vec::new();
    loop {
        let (current, wait) = target.timing(start.elapsed());
        if current != phase {
            bytes.clear();
            target.paint(&mut bytes, phase, current)?;
            io::stderr().write_all(&bytes)?;
            phase = current;
        }
        if event::poll(wait)? {
            let input = event::read()?;
            if !crate::terminal::motion(&input) {
                super::with_screen(|s| {
                    s.phase = phase;
                    if matches!(input, Event::Resize(..)) {
                        s.previous.clear();
                    }
                });
                return Ok(input);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use unicode_width::UnicodeWidthChar;

    #[test]
    fn compact_orbit_moves_within_the_brand_and_never_touches_input() {
        assert_eq!(satellite(0), satellite(LOGO_PERIOD));
        for step in 1..=LOGO_PERIOD {
            let cells = satellite(step);
            assert_ne!(cells, satellite(step - 1));
            assert!(cells.iter().all(|(_, g)| g.width() == Some(1)));
            let mut bytes = Vec::new();
            Target::Logo.paint(&mut bytes, step - 1, step).unwrap();
            assert!(bytes.starts_with(b"\x1b7\x1b[1;") && bytes.ends_with(b"\x1b8"));
            assert!(bytes.len() < 128);
        }
    }

    #[test]
    fn sky_loops_and_writes_bounded_deltas_without_moving_the_caret() {
        assert_eq!(frame(PERIOD), *sky(0));
        let mut prev = *sky(0);
        for tick in 1..=PERIOD {
            let current = frame(tick);
            assert_ne!(prev, current);
            assert!(current
                .iter()
                .flatten()
                .all(|(_, ch)| ch.width() == Some(1)));
            let mut bytes = Vec::new();
            patch(&mut bytes, (11, 6), &prev, &current).unwrap();
            assert!(bytes.starts_with(b"\x1b7") && bytes.ends_with(b"\x1b8"));
            assert!(bytes.len() < 1536, "tick {tick}, {} bytes", bytes.len());
            prev = current;
        }
    }
}
