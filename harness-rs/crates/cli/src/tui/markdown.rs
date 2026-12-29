//! Assistant Markdown only. Keep text and terminal styles separate all the way
//! through wrapping. The same rows work in monochrome, on replay and live.
use super::{row, Row, Style};
use crate::terminal::clean;
use pulldown_cmark::{
    Alignment, CodeBlockKind, Event::*, HeadingLevel, Options, Parser, Tag, TagEnd,
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

#[cfg(test)]
mod tests;

pub(super) fn render(text: &str, width: usize) -> Vec<Row> {
    let mut out = Layout {
        width,
        ..Layout::default()
    };
    let mut styles = vec![Style::Plain];
    let mut lists = Vec::new();
    let mut links = Vec::new();
    let mut table = Table::default();
    let options = Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS;
    for (event, range) in Parser::new_ext(text, options).into_offset_iter() {
        match event {
            Start(Tag::Heading { level, .. }) => {
                let (color, mark) = match level {
                    HeadingLevel::H1 => (Style::Star, "✦  "),
                    HeadingLevel::H2 => (Style::Brand, "◈  "),
                    _ => (Style::Violet, "›  "),
                };
                out.begin(Margin::Label(color, mark.into()));
                styles.push(Style::Title);
            }
            End(TagEnd::Heading(_)) => {
                out.end();
                styles.pop();
            }
            Start(Tag::BlockQuote(_)) => out.begin(Margin::Bar(Style::Violet)),
            End(TagEnd::BlockQuote(_)) => out.end(),
            Start(Tag::List(start)) => {
                out.flush();
                lists.push(start);
            }
            End(TagEnd::List(_)) => {
                lists.pop();
                out.gap = lists.is_empty();
            }
            Start(Tag::Item) => {
                let label = match lists.last_mut() {
                    Some(Some(n)) => {
                        let label = format!("{n}. ");
                        *n += 1;
                        label
                    }
                    _ => "• ".into(),
                };
                out.begin(Margin::Label(Style::Action, label));
            }
            TaskListMarker(checked) => {
                if let Some(Margin::Label(color, label)) = out.margins.last_mut() {
                    if label == "• " {
                        label.clear();
                    }
                    *color = if checked { Style::Action } else { Style::Star };
                    label.push_str(if checked { "✓ " } else { "□ " });
                }
            }
            End(TagEnd::Item) => out.end(),
            Start(Tag::CodeBlock(kind)) => {
                out.flush();
                out.line = row(Style::Focus, "╭─");
                if let CodeBlockKind::Fenced(info) = kind {
                    if !info.is_empty() {
                        out.line.append_span(Style::Halo, " ");
                        out.text(Style::Halo, &info);
                    }
                }
                out.begin(Margin::Bar(Style::Focus));
                styles.push(Style::Code);
            }
            End(TagEnd::CodeBlock) => {
                out.end();
                styles.pop();
                out.emit(row(Style::Focus, "╰─"));
                out.gap = true;
            }
            Rule => {
                out.flush();
                out.divider();
            }
            Start(Tag::Strong) => styles.push(Style::Title),
            Start(Tag::Emphasis) => styles.push(Style::Violet),
            End(TagEnd::Strong | TagEnd::Emphasis) => {
                styles.pop();
            }
            Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. }) => {
                links.push((out.line.1.len(), dest_url));
                styles.push(Style::Action);
            }
            End(TagEnd::Link | TagEnd::Image) => {
                styles.pop();
                if let Some((start, target)) = links.pop() {
                    // Expose the actual destination without emitting OSC hyperlinks.
                    let label = out.line.1.get(start..);
                    if !target.is_empty() && label != Some(target.as_ref()) {
                        if label != Some("") {
                            out.line.append_span(Style::Muted, " ↗ ");
                        }
                        out.text(Style::Brand, &target);
                    }
                }
            }
            Start(Tag::Table(align)) => {
                out.flush();
                table.align = align;
            }
            Start(Tag::TableHead) => styles.push(Style::Title),
            End(TagEnd::TableCell) => {
                table.cells.push(std::mem::take(&mut out.line));
                table.last_cell_end = range.end;
            }
            End(end @ (TagEnd::TableHead | TagEnd::TableRow)) => {
                if end == TagEnd::TableHead {
                    styles.pop();
                }
                // GFM discards surplus columns. A response in progress or a
                // mistyped separator must not hide the rest of a command.
                let extra = text
                    .get(table.last_cell_end..range.end)
                    .unwrap_or_default()
                    .trim()
                    .trim_matches('|')
                    .trim();
                if !extra.is_empty() {
                    if let Some(last) = table.cells.last_mut() {
                        last.append_span(Style::Border, " │ ");
                        last.append_span(Style::Plain, &extra.replace('\t', "    "));
                    }
                }
                table.rows.push(std::mem::take(&mut table.cells));
            }
            End(TagEnd::Table) => {
                std::mem::take(&mut table).draw(&mut out);
                out.gap = true;
            }
            Text(s) | Html(s) | InlineHtml(s) => out.text(*styles.last().unwrap(), &s),
            Code(s) => out.text(Style::Star, &s),
            SoftBreak | HardBreak => out.flush(),
            End(TagEnd::Paragraph | TagEnd::HtmlBlock) => {
                out.flush();
                out.gap = true;
            }
            _ => {}
        }
    }
    out.flush();
    if out.rows.is_empty() {
        out.text(Style::Plain, text);
        out.flush();
    }
    out.rows
}

enum Margin {
    Bar(Style),
    Label(Style, String),
    Indent(usize),
}

#[derive(Default)]
struct Layout {
    width: usize,
    rows: Vec<Row>,
    line: Row,
    margins: Vec<Margin>,
    gap: bool,
}

impl Layout {
    fn begin(&mut self, margin: Margin) {
        self.flush();
        self.margins.push(margin);
    }

    fn end(&mut self) {
        self.flush();
        self.margins.pop();
    }

    fn text(&mut self, color: Style, s: &str) {
        // Numeric entities can decode to controls even in sanitized Markdown.
        let safe = clean(s);
        for part in safe.split_inclusive('\n') {
            let line = part.trim_end_matches('\n');
            if line.contains('\t') {
                self.line.append_span(color, &line.replace('\t', "    "));
            } else {
                self.line.append_span(color, line);
            }
            if part.ends_with('\n') {
                let line = std::mem::take(&mut self.line);
                self.emit(line);
            }
        }
    }

    fn flush(&mut self) {
        if !self.line.1.is_empty() {
            let line = std::mem::take(&mut self.line);
            self.emit(line);
        }
    }

    fn available(&self) -> usize {
        let indent = self
            .margins
            .iter()
            .map(|m| match m {
                Margin::Bar(_) => 2,
                Margin::Label(_, text) => text.width(),
                Margin::Indent(n) => *n,
            })
            .sum::<usize>();
        // Drop decorative margins before squeezing out a double-width glyph.
        if indent + 2 <= self.width {
            self.width - indent
        } else {
            self.width
        }
    }

    fn emit(&mut self, content: Row) {
        if self.gap && !self.rows.is_empty() {
            self.rows.push(Row::default());
        }
        self.gap = false;
        let free = self.available();
        if free == self.width && content.1.len() <= free && content.1.width() <= free {
            self.rows.push(content);
            return;
        }
        for line in content.folded(free) {
            if free == self.width {
                self.rows.push(line);
                continue;
            }
            let mut full = Row::default();
            for margin in &mut self.margins {
                match margin {
                    Margin::Bar(style) => full.append_span(*style, "│ "),
                    Margin::Label(style, label) => {
                        full.append_span(*style, label);
                        *margin = Margin::Indent(label.width());
                    }
                    Margin::Indent(n) => full.append_span(Style::Plain, &" ".repeat(*n)),
                }
            }
            full.append_row(&line);
            self.rows.push(full);
        }
    }

    fn divider(&mut self) {
        self.emit(row(Style::Border, "─".repeat(self.available())));
    }
}

impl Row {
    fn append_span(&mut self, style: Style, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.1.is_empty() {
            self.0 = style;
        } else if self.2.last().map_or(self.0, |s| s.1) != style {
            self.2.push((self.1.len(), style));
        }
        self.1.push_str(text);
    }

    fn append_row(&mut self, other: &Row) {
        let base = self.1.len();
        self.append_span(other.0, &other.1);
        self.2
            .extend(other.2.iter().map(|(i, style)| (base + i, *style)));
    }

    fn folded(self, width: usize) -> Vec<Row> {
        if self.1.width() <= width {
            return vec![self];
        }
        let mut result = vec![];
        let mut line = Row::default();
        let mut col = 0;
        let mut runs = self.2.into_iter().peekable();
        let mut style = self.0;
        for (i, word) in self.1.split_word_bound_indices() {
            let cells = word.width();
            if col > 0 && col + cells > width && cells <= width && self.0 != Style::Code {
                result.push(std::mem::take(&mut line));
                col = 0;
            }
            for (j, glyph) in word.grapheme_indices(true) {
                while runs.peek().is_some_and(|r| r.0 <= i + j) {
                    style = runs.next().unwrap().1;
                }
                let cells = glyph.width();
                if col > 0 && col + cells > width {
                    result.push(std::mem::take(&mut line));
                    col = 0;
                }
                line.append_span(style, glyph);
                col += cells;
            }
        }
        result.push(line);
        result
    }
}

#[derive(Default)]
struct Table {
    align: Vec<Alignment>,
    rows: Vec<Vec<Row>>,
    cells: Vec<Row>,
    last_cell_end: usize,
}

impl Table {
    fn draw(self, out: &mut Layout) {
        let n = self.align.len();
        let mut room = out.available().saturating_sub(3 * n.saturating_sub(1));
        if n == 0 || room < 4 * n || n > 16 {
            // A phone-sized terminal can still show all values in source order.
            // Also bound padding amplification for very wide sparse tables.
            for (i, cells) in self.rows.into_iter().enumerate() {
                let mut line = Row::default();
                for (j, cell) in cells.iter().enumerate() {
                    if j > 0 {
                        line.append_span(Style::Border, " │ ");
                    }
                    line.append_row(cell);
                }
                out.emit(line);
                if i == 0 {
                    out.divider();
                }
            }
            return;
        }

        // Assign small columns their natural widths before sharing the space
        // left over among long paths and prose.
        let mut widths = vec![2; n];
        for cells in &self.rows {
            for (w, cell) in widths.iter_mut().zip(cells) {
                *w = (*w).max(cell.1.width());
            }
        }
        let mut cols = (0..n).collect::<Vec<_>>();
        cols.sort_unstable_by_key(|&j| widths[j]);
        for (i, j) in cols.into_iter().enumerate() {
            widths[j] = widths[j].min(room / (n - i));
            room -= widths[j];
        }
        for (i, cells) in self.rows.into_iter().enumerate() {
            let columns = cells
                .into_iter()
                .zip(&widths)
                .map(|(cell, &w)| cell.folded(w))
                .collect::<Vec<_>>();
            for k in 0..columns.iter().map(Vec::len).max().unwrap_or(0) {
                let mut line = Row::default();
                for (j, col) in columns.iter().enumerate() {
                    if j > 0 {
                        line.append_span(Style::Border, " │ ");
                    }
                    let cell = col.get(k);
                    let pad = widths[j].saturating_sub(cell.map_or(0, |r| r.1.width()));
                    let left = match self.align[j] {
                        Alignment::Right => pad,
                        Alignment::Center => pad / 2,
                        _ => 0,
                    };
                    line.append_span(Style::Plain, &" ".repeat(left));
                    if let Some(cell) = cell {
                        line.append_row(cell);
                    }
                    if j + 1 < n {
                        line.append_span(Style::Plain, &" ".repeat(pad - left));
                    }
                }
                out.emit(line);
            }
            if i == 0 {
                let rule = widths.iter().map(|&w| "─".repeat(w)).collect::<Vec<_>>();
                out.emit(row(Style::Border, rule.join("─┼─")));
            }
        }
    }
}
