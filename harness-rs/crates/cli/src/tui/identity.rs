//! Responsive masthead, settings and welcome screen.
use super::{fit, orbit, row, Header, Row, Screen, Style};
use unicode_width::UnicodeWidthStr;

impl Screen {
    pub(super) fn masthead(&mut self, width: usize, interactive: bool) -> [Row; 2] {
        let edge = width.saturating_sub(2);
        let h = &self.header;
        let help = "F1 快捷键";
        if self.orbit == Some(orbit::Target::Logo) && edge < h.mode.width() + 22 {
            self.orbit = None;
        }
        let logo = self.orbit == Some(orbit::Target::Logo);
        let min_brand = if logo { 26 } else { 20 };
        let bar = if interactive && edge >= h.mode.width() + help.width() + min_brand {
            let start = edge - help.width();
            self.controls.push((0, start..edge, "/help"));
            h.brand(start - 4, logo)
                .then(Style::Muted, "    ")
                .then(Style::Brand, help)
        } else {
            h.brand(edge, logo)
        };
        let info = if interactive && edge >= 27 {
            self.toolbar(edge)
        } else if !h.ready {
            h.context(edge)
        } else {
            let route = if width < 63 || h.provider.is_empty() {
                format!("{}  ·  {}", h.model, h.effort)
            } else {
                format!("{} / {}", h.provider, h.model)
            };
            h.context(edge.saturating_sub(route.width() + 2))
                .right(Style::Muted, &route, edge)
        };
        [bar, info]
    }

    fn toolbar(&mut self, edge: usize) -> Row {
        let h = &self.header;
        let gap = if edge >= 64 {
            "    "
        } else if edge >= 36 {
            "  "
        } else {
            " "
        };
        let arrow = if edge >= 36 { " ▾" } else { "▾" };
        let padding = 3 * gap.width() + 4 * arrow.width();
        let mut labels = ["供应商", "模型", "思考", "技能"].map(str::to_owned);
        if edge >= 47 {
            labels[2] = format!("思考 {}", h.effort);
            labels[3] = format!("技能 {}", h.skills.len());
        }
        if h.ready && edge >= 60 {
            // Give long model IDs room without pushing any control offscreen.
            let room = edge.saturating_sub(padding + labels[2].width() + labels[3].width() + 10);
            if !h.provider.is_empty() {
                labels[0] = fit(&h.provider, (room / 3).min(22));
            }
            labels[1] = fit(&h.model, room.saturating_sub(labels[0].width()).min(38));
        }
        let total = padding + labels.iter().map(|s| s.width()).sum::<usize>();
        let start = edge.saturating_sub(total);
        let mut bar = h.context(start.saturating_sub(2));
        let space = start.saturating_sub(bar.1.width());
        bar = bar.then(Style::Plain, &" ".repeat(space));
        for (i, label) in labels.iter().enumerate() {
            if i > 0 {
                bar = bar.then(Style::Plain, gap);
            }
            let left = bar.1.width();
            bar = bar.then(Style::Plain, label).then(Style::Action, arrow);
            self.controls
                .push((1, left..bar.1.width(), crate::commands::QUICK[i]));
        }
        bar
    }
}

impl Header {
    fn brand(&self, edge: usize, logo: bool) -> Row {
        let status = if edge >= self.mode.width() + 16 {
            self.mode.as_str()
        } else {
            self.mode.rsplit("  ·  ").next().unwrap_or(&self.mode)
        };
        let mode = if self.plan {
            Style::Star
        } else {
            Style::Action
        };
        let mut bar = if logo {
            orbit::logo()
        } else {
            row(Style::Action, "  ◉ ")
        }
        .then(Style::Title, "WorldBase");
        if edge >= 64 && edge >= bar.1.width() + status.width() + 11 {
            bar = bar.then(Style::Muted, concat!("  v", env!("CARGO_PKG_VERSION")));
        }
        let available = edge.saturating_sub(bar.1.width() + status.width() + 9);
        if available > 8 {
            bar = bar
                .then(Style::Border, "   /   ")
                .then(Style::Plain, &fit(&self.folder, available));
        }
        if edge < bar.1.width() + status.width() + 2 {
            bar = row(Style::Action, "  ◉");
        }
        bar.right(mode, status, edge)
    }

    fn context(&self, edge: usize) -> Row {
        let mut info = row(Style::Muted, "  ");
        if !self.ready {
            return info.then(Style::Star, &fit(&self.model, edge.saturating_sub(2)));
        }
        if edge < 6 {
            return info;
        }
        info = info.then(Style::Muted, &fit(&self.title, edge - 2));
        if !self.source.is_empty() && edge >= info.1.width() + self.source.width() + 5 {
            info = info
                .then(Style::Border, "  ·  ")
                .then(Style::Muted, &self.source);
        }
        let room = edge.saturating_sub(info.1.width() + 5);
        if !self.skills.is_empty() && room >= 3 {
            info = info
                .then(Style::Action, "   + ")
                .then(Style::Plain, &fit(&self.skills.join(" · "), room));
        }
        info
    }

    pub(super) fn globe_origin(&self, width: usize, height: usize) -> Option<(u16, u16)> {
        let min_width = if self.ready { 72 } else { 76 };
        (width >= min_width && height >= orbit::HEIGHT).then(|| {
            (
                (width.saturating_sub(76) / 2) as u16,
                ((height - orbit::HEIGHT) / 2) as u16,
            )
        })
    }

    pub(super) fn welcome(&self, width: usize, height: usize) -> Vec<Row> {
        let origin = self.globe_origin(width, height);
        let with_globe = origin.is_some();
        let indent = origin.map_or(2, |(x, _)| usize::from(x));
        let mut rows: Vec<Row> = if with_globe {
            (0..orbit::HEIGHT)
                .map(|i| orbit::row_at(i, indent).then(Style::Plain, "     "))
                .collect()
        } else {
            vec![row(Style::Plain, " ".repeat(indent)); height.min(7)]
        };
        let (title, items) = if !self.ready {
            (
                "先接入一个模型",
                [
                    ("/provider add", "添加 API 或本地模型"),
                    ("/provider init", "生成外部配置文件"),
                    ("/model", "选择已有模型"),
                    ("/help", "查看全部命令"),
                ],
            )
        } else {
            (
                if self.plan {
                    "想先规划什么？"
                } else {
                    "今天想做什么？"
                },
                [
                    if self.plan {
                        ("/plan off", "退出只读计划")
                    } else {
                        ("/plan", "先看方案再动手")
                    },
                    ("/resume", "继续上次的工作"),
                    ("/skill", "挑选这次要用的技能"),
                    ("/next", "看看下一步建议"),
                ],
            )
        };
        let top = usize::from(with_globe);
        if let Some(r) = rows.get_mut(top) {
            *r = std::mem::take(r).then(Style::Title, title);
        }
        let gap = usize::from(height >= 6);
        for (r, (cmd, text)) in rows.iter_mut().skip(top + 1 + gap).zip(items) {
            let pad = if self.ready { 11 } else { 16 };
            *r = std::mem::take(r)
                .then(Style::Action, &format!("{cmd:<pad$}"))
                .then(Style::Plain, text);
        }
        if with_globe && width >= 80 {
            rows[8] =
                std::mem::take(&mut rows[8]).then(Style::Muted, "/  查看命令     @  引用文件");
        }
        let mut center = vec![Row::default(); height.saturating_sub(rows.len()) / 2];
        center.extend(rows);
        center
    }
}
