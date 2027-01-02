//! Calendar signals for evidence retrieval. Never replace the source
//! date with an event date, a read time or a model inference.
//! Ambiguous comparisons are left to the reader with the original dates.
use chrono::{Datelike, Days, Local, Months, NaiveDate};
use regex::Regex;
use std::sync::LazyLock;

pub(super) fn local_date(stamp: &str) -> Option<NaiveDate> {
    if stamp.len() == 10 {
        return NaiveDate::parse_from_str(stamp, "%Y-%m-%d").ok();
    }
    chrono::DateTime::parse_from_rfc3339(stamp)
        .ok()
        .map(|t| t.with_timezone(&Local).date_naive())
}

#[derive(Debug)]
pub(super) struct Window {
    start: NaiveDate,
    end: NaiveDate,
    grace: i64,
}

fn count(text: &str) -> Option<u32> {
    let n = match text.trim() {
        "a" | "an" | "one" | "一" => 1,
        "two" | "a couple of" | "二" | "两" => 2,
        "three" | "三" => 3,
        "four" | "四" => 4,
        "five" | "五" => 5,
        "six" | "六" => 6,
        "seven" | "七" => 7,
        "eight" | "八" => 8,
        "nine" | "九" => 9,
        "ten" | "十" => 10,
        "eleven" | "十一" => 11,
        "twelve" | "十二" => 12,
        s => s.parse().ok()?,
    };
    (1..=3650).contains(&n).then_some(n)
}

const WEEKDAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

impl Window {
    fn day(date: NaiveDate, grace: i64) -> Self {
        Self {
            start: date,
            end: date,
            grace,
        }
    }

    pub(super) fn parse(query: &str, reference: NaiveDate) -> Option<Self> {
        static TIME: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
            r"(?xi)",
            r"(?P<year>[0-9]{4})[-/年](?P<month>[0-9]{1,2})[-/月](?P<day>[0-9]{1,2})[日号]?",
            r"|(?-u:\b)(?P<rel>today|day\s+before\s+yesterday|yesterday)(?-u:\b)|(?P<zh>今天|昨日|昨天|前天)",
            r"|(?-u:\b)(?:last\s+(?P<span>[0-9]+|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+|past\s+(?:(?P<past>[0-9]+|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+)?)(?P<rolling>days?|weeks?|months?|years?)(?-u:\b)",
            r"|(?P<rolling_zh>最近|过去|近)\s*(?P<span_zh>[0-9一二两三四五六七八九十]+)\s*个?\s*(?P<span_unit>天|周|星期|月|年)",
            r"|(?-u:\b)(?P<period>last|this|previous)\s+(?P<unit>week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?-u:\b)",
            r"|(?P<period_zh>上|本|这)个?(?P<unit_zh>(?:周|星期)[一二三四五六日天]?|月)",
            r"|(?-u:\b)(?P<number>[0-9]+|a|an|one|two|a\s+couple\s+of|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?P<ago>day|week|month|year)s?\s+ago(?-u:\b)",
            r"|(?P<nzh>[0-9一二两三四五六七八九十]+)\s*个?\s*(?P<ago_zh>天|周|星期|月|年)前",
        )).unwrap()
        });
        let text = query.to_ascii_lowercase();
        let mut matches = TIME.captures_iter(&text);
        let c = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        let get = |name: &str| c.name(name).map(|v| v.as_str());
        if let Some(year) = get("year") {
            let m = c.get(0)?;
            if text[..m.start()].ends_with(|ch: char| ch.is_ascii_digit())
                || text[m.end()..].starts_with(|ch: char| ch.is_ascii_digit())
            {
                return None;
            }
            return Some(Self::day(
                NaiveDate::from_ymd_opt(
                    year.parse().ok()?,
                    get("month")?.parse().ok()?,
                    get("day")?.parse().ok()?,
                )?,
                0,
            ));
        }
        let prior = |n| reference.checked_sub_days(Days::new(n));
        if let Some(rel) = get("rel").or(get("zh")) {
            let delta = match rel {
                "today" | "今天" => 0,
                "yesterday" | "昨天" | "昨日" => 1,
                _ => 2,
            };
            return Some(Self::day(prior(delta)?, 0));
        }
        // A rolling interval differs from a named calendar period.
        if let Some(unit) = get("rolling").or(get("span_unit")) {
            let n = count(
                get("span")
                    .or(get("past"))
                    .or(get("span_zh"))
                    .unwrap_or("one"),
            )?;
            let start = match unit.trim_end_matches('s') {
                "day" | "天" => prior(u64::from(n) - 1)?,
                "week" | "周" | "星期" => prior(u64::from(n) * 7 - 1)?,
                "month" | "月" => reference.checked_sub_months(Months::new(n))?.succ_opt()?,
                "year" | "年" => reference
                    .checked_sub_months(Months::new(n * 12))?
                    .succ_opt()?,
                _ => return None,
            };
            return Some(Self {
                start,
                end: reference,
                grace: 0,
            });
        }
        if let Some(period) = get("period").or(get("period_zh")) {
            let previous = matches!(period, "last" | "previous" | "上");
            let unit = get("unit").or(get("unit_zh"))?;
            if unit == "year" {
                let year = reference.year() - i32::from(previous);
                let start = NaiveDate::from_ymd_opt(year, 1, 1)?;
                let end = NaiveDate::from_ymd_opt(year, 12, 31)?.min(reference);
                return Some(Self {
                    start,
                    end,
                    grace: 0,
                });
            }
            if matches!(unit, "month" | "月") {
                let start = reference
                    .with_day(1)?
                    .checked_sub_months(Months::new(u32::from(previous)))?;
                let end = start.checked_add_months(Months::new(1))?.pred_opt()?;
                return Some(Self {
                    start,
                    end: end.min(reference),
                    grace: 0,
                });
            }
            let weekday = reference.weekday().num_days_from_monday() as u64;
            if let Some(i) = WEEKDAYS.iter().position(|&d| d == unit) {
                let days = (weekday + 7 - i as u64) % 7;
                if !previous && days > weekday {
                    return None;
                }
                return Some(Self::day(
                    prior(if previous && days == 0 { 7 } else { days })?,
                    0,
                ));
            }
            let monday = prior(weekday + if previous { 7 } else { 0 })?;
            if let Some(i) = "一二三四五六日天".chars().position(|d| unit.ends_with(d)) {
                let date = monday.checked_add_days(Days::new(i.min(6) as u64))?;
                return (date <= reference).then(|| Self::day(date, 0));
            }
            return Some(Self {
                start: monday,
                end: monday.checked_add_days(Days::new(6))?.min(reference),
                grace: 0,
            });
        }
        let n = count(get("number").or(get("nzh"))?)?;
        Some(match get("ago").or(get("ago_zh"))? {
            "day" | "天" => Self::day(prior(n as u64)?, 0),
            "week" | "周" | "星期" => Self::day(prior(n as u64 * 7)?, 2),
            "month" | "月" => Self::day(reference.checked_sub_months(Months::new(n))?, 5),
            "year" | "年" => Self::day(reference.checked_sub_months(Months::new(n * 12))?, 14),
            _ => return None,
        })
    }

    pub(super) fn precision(&self) -> f32 {
        match (self.end - self.start).num_days() {
            0 if self.grace == 0 => 1.,
            0..=6 => 0.7,
            7..=31 => 0.45,
            _ => 0.2,
        }
    }

    pub(super) fn weight(&self, date: Option<NaiveDate>) -> f32 {
        let Some(date) = date else { return 0.0 };
        let distance = (date - date.clamp(self.start, self.end)).num_days().abs();
        if distance == 0 {
            1.0
        } else if distance <= self.grace {
            0.5
        } else {
            0.0
        }
    }
}

/// A query about when the user *said* something targets the source date.
/// A question about a completed action can instead refer to the day
/// described by a first-hand account in a later message.
pub(super) fn about_speech(query: &str) -> bool {
    static SAID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
        \b(?:said|say|told|tell|mention(?:ed)?|wrote|write|ask(?:ed)?|discuss(?:ed)?|talk(?:ed)?|conversation|message|chat|thread)\b
        |提到|提过|说过|说的|提及|问过|问你|讨论|聊过|聊的|发的消息|告诉|对话
    ",
        )
        .unwrap()
    });
    SAID.is_match(query)
}

impl Window {
    /// Look for one explicit day in a completed first-person statement.
    /// This is a bounded, transient signal. A plan, an ambiguous date or
    /// a question about when something was mentioned keeps its source vote.
    pub(super) fn account_weight(&self, date: Option<NaiveDate>, text: &str) -> f32 {
        use crate::local_model::{experiential, statement_spans};
        static HYPOTHETICAL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?ix)
            \b(?:if|would|could|suppose|imagine|might|planning|tomorrow)\b
            |假如|假设|如果|计划|打算|准备|明天|可能
        ",
            )
            .unwrap()
        });
        let ordinary = self.weight(date);
        let Some(source) = date else { return ordinary };
        if text.len() > 6000 || self.start > source || !experiential(text) {
            return ordinary;
        }
        let mut found = None;
        for (span, assertion) in statement_spans(text).into_iter().take(6) {
            let sentence = &text[span];
            if !assertion
                || !experiential(sentence)
                || about_speech(sentence)
                || HYPOTHETICAL.is_match(sentence)
            {
                continue;
            }
            if let Some(when) = Self::parse(sentence, source) {
                if when.start != when.end || when.end > source || when.grace > 0 {
                    continue;
                }
                if found.is_some_and(|other| other != when.start) {
                    return ordinary;
                }
                found = Some(when.start);
            }
        }
        match found {
            Some(day) => 0.45 * ordinary + 1.15 * self.weight(Some(day)),
            None => ordinary,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn date(text: &str) -> NaiveDate {
        local_date(text).unwrap()
    }

    #[test]
    fn a_first_hand_account_can_locate_an_event_without_redating_its_message() {
        let day = date("2026-12-03");
        let at = Window::parse("昨天我跑了多久？", day).unwrap();
        let d = Some(day);
        for text in [
            "我昨天跑了三十分钟。",
            "I finished a short run yesterday.",
            "I ran yesterday. Yesterday was fine.",
        ] {
            assert!(at.account_weight(d, text) > 1.);
        }
        for text in [
            "她昨天跑了三十分钟。",
            "如果我昨天跑了三十分钟。",
            "我昨天跑了多久？",
            "I finished a run today.",
            "If I finished a run yesterday, what would happen?",
            "I finished yesterday. I finished today.",
            "我刚才问你昨天跑了几公里。",
        ] {
            assert_eq!(at.account_weight(d, text), 0., "{text}");
        }
        assert!(about_speech("When did I mention it in chat?"));
        assert!(about_speech("我昨天说过的时间是几点？"));
        assert_eq!(at.account_weight(None, "我昨天发布了新版本。"), 0.);
    }

    #[test]
    fn boundaries_and_leap_years_are_calendar_based() {
        let today = date("2024-03-04");
        for (query, target) in [
            ("上周日记录的发布", "2024-03-03"),
            ("上个星期天", "2024-03-03"),
            ("本周一的验收", "2024-03-04"),
            ("we agreed last Monday", "2024-02-26"),
            ("day before yesterday", "2024-03-02"),
            ("上个月的变更", "2024-02-01"),
            ("上周改动", "2024-02-29"),
            ("last week", "2024-03-03"),
            ("the issue ten days ago", "2024-02-23"),
            ("两周前讨论的", "2024-02-19"),
            ("2024年2月29日", "2024-02-29"),
            ("2024/2/28", "2024-02-28"),
            ("三天前", "2024-03-01"),
        ] {
            let w = Window::parse(query, today).unwrap();
            assert_eq!(w.weight(Some(date(target))), 1.0, "{query}");
            assert_eq!(w.weight(None), 0.);
            assert_eq!(w.weight(Some(date("2024-03-14"))), 0.);
        }
        let month = Window::parse("a month ago", date("2024-03-31")).unwrap();
        assert_eq!(month.weight(Some(date("2024-02-29"))), 1.);
        assert_eq!(month.weight(Some(date("2024-03-01"))), 0.5);
    }

    #[test]
    fn rolling_ranges_end_today_and_named_periods_use_the_calendar() {
        let today = date("2024-03-04");
        for q in [
            "within the past two weeks",
            "last 14 days",
            "最近两周的进展",
            "过去14天的会话",
        ] {
            let w = Window::parse(q, today).unwrap();
            assert_eq!(w.weight(Some(today)), 1.);
            assert_eq!(w.weight(Some(date("2024-02-20"))), 1.);
            assert_eq!(w.weight(Some(date("2024-02-19"))), 0.);
        }
        assert_eq!(
            Window::parse("last week", today)
                .unwrap()
                .weight(Some(today)),
            0.
        );
        assert_eq!(
            Window::parse("past week", today)
                .unwrap()
                .weight(Some(today)),
            1.
        );
        assert!(Window::parse("past week vs yesterday", today).is_none());
        assert!(Window::parse("past 0 days", today).is_none());
    }

    #[test]
    fn ignore_conflicts_unspecified_dates_and_invalid_dates() {
        for query in [
            "上周和这周",
            "last month vs. yesterday",
            "2023-02-29",
            "last project",
            "随便说说",
            "9999999 days ago",
            "2024-12-123",
            "2024-01-01 到 2024-02-01",
        ] {
            assert!(
                Window::parse(query, date("2024-03-04")).is_none(),
                "{query}"
            );
        }
        assert_eq!(local_date("now"), None);
        let stamp = "2024-03-04T23:15:37-05:00";
        let converted = "2024-03-05T04:15:37Z";
        assert!(local_date(stamp).is_some());
        assert_eq!(local_date(stamp), local_date(converted));
    }
}
