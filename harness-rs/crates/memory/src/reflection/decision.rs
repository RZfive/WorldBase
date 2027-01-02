//! Infer a trade-off only if distinct, human-supplied comparisons rule out
//! plausible alternative explanations. Never persist the options, amounts,
//! tool names or a quoted recommendation. The resulting hypothesis can
//! inform a comparison, never select a vendor or authorize a purchase.
use super::{Advice, Vote};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::LazyLock};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Contrast {
    // Bit sets of strictly better and worse attributes for the selected
    // option. Position is used only to exclude always selecting the first.
    improved: u8,
    sacrificed: u8,
    second: bool,
    b: bool,
    alternatives: [u8; 16],
}

const FACTORS: [Advice; 5] = [
    Advice::RunningCost,
    Advice::Latency,
    Advice::Disk,
    Advice::Memory,
    Advice::Throughput,
];
const LIMIT: u8 = (1 << FACTORS.len()) - 1;

pub(super) struct Selection<'a> {
    pub options: &'a str,
    label: char,
}

pub(super) fn selection(text: &str) -> Option<Selection<'_>> {
    static SELECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)(?:^|[。.，,;；\n!！])\s*(?:我(?:最终|最后|决定)?(?:选|选择|采用|选用)|我(?:最终)?决定用|i (?:choose|chose|pick|picked|opt for|went with))\s*(?:(?:方案|选项|option|plan)\s*)?([ab甲乙])[。.!！\s]*$"
    ).unwrap()
    });
    let found = SELECT.captures(text)?;
    Some(Selection {
        options: text[..found.get(0)?.start()].trim(),
        label: found.get(1)?.as_str().chars().next()?.to_ascii_uppercase(),
    })
}

struct Attribute {
    pattern: Regex,
    high: bool,
}
static ATTRIBUTES: LazyLock<Vec<Attribute>> = LazyLock::new(|| {
    [
    (r"(?:月费|月租|每月(?:费用|成本|价格)?|monthly (?:fee|cost|price))",r"元|美元|usd|cny",false),
    (r"(?:延迟|时延|响应时间|latency|response time)",r"毫秒|秒|ms|s",false),
    (r"(?:磁盘占用|占用磁盘|安装包(?:体积|大小)?|安装体积|disk (?:usage|footprint)|package size)",r"mib|gib|mb|gb",false),
    (r"(?:内存占用|占用内存|峰值内存|内存消耗|ram usage|peak memory|memory (?:usage|footprint))",r"mib|gib|mb|gb",false),
    (r"(?:吞吐量?|throughput)",r"qps|rps|次/秒|请求/秒|ops/s",true),
].into_iter().map(|(name,unit,high)|Attribute{
    pattern:Regex::new(&format!(r"(?i){name}\s*(?:为|是|:|：|=|of|is)?\s*([0-9]{{1,9}}(?:\.[0-9]{{1,5}})?)\s*({unit})(?:[^A-Za-z0-9/]|$)")).unwrap(),high
}).collect()
});

impl Attribute {
    fn value(&self, text: &str) -> Option<(f64, &'static str)> {
        let mut values = self.pattern.captures_iter(text);
        let one = values.next()?;
        if values.next().is_some() {
            return None;
        }
        let v = one[1].parse::<f64>().ok()?;
        let (scale, unit) = match one[2].to_ascii_lowercase().as_str() {
            "元" | "cny" => (1.0, "CNY"),
            "美元" | "usd" => (1.0, "USD"),
            "毫秒" | "ms" => (1.0, "ms"),
            "秒" | "s" => (1_000.0, "ms"),
            "mib" => (1.0, "MiB"),
            "gib" => (1_024.0, "MiB"),
            "mb" => (1.0, "MB"),
            "gb" => (1_000.0, "MB"),
            "qps" => (1.0, "qps"),
            "rps" | "请求/秒" => (1.0, "rps"),
            "次/秒" | "ops/s" => (1.0, "ops/s"),
            _ => return None,
        };
        Some((v * scale, unit))
    }
}

pub(super) fn constrained(text: &str) -> bool {
    static OVERRIDE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)另有原因|没得选|只剩|没有选择|买不到|未上架|缺货|仅供|不支持|不可用|不符合|不满足|限定|限制为|得选|只允许|只许|优先|更看重|看重的是|首要|最重要|预算|上限|必须|强制|不考虑|无需考虑|忽略|被迫|只能选|不能选|不得不|要求是|不在乎|不在意|靠前|先看|不超过|至多|至少|不能大于|必须低于|最便宜|最快|最省|最低|最小|最短|最高|越低|越高|不要|排除|拒绝|\b(?:must|prioriti[sz]e|priorit(y|ies)|budget|ignore|exclude|required|forced|unavailable|cannot|out of stock|no choice|only allowed|cheapest|fastest|lowest|highest|at (?:least|most))\b").unwrap()
    });
    OVERRIDE.is_match(text)
}

pub(super) static LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:^|[。.；;\n，,:：?？!！])\s*(?:(?:方案|选项|产品|服务|option|plan)\s*)?([abc](?-u:\b)|[甲乙丙丁])\s*[:：、]?\s*"
    ).unwrap()
});
fn options(text: &str) -> Option<[(char, &str); 2]> {
    let mut candidates = LABEL.captures_iter(text);
    let left = candidates.next()?;
    let right = candidates.next()?;
    if candidates.next().is_some() {
        return None;
    }
    let l = left.get(1)?.as_str().chars().next()?.to_ascii_uppercase();
    let r = right.get(1)?.as_str().chars().next()?.to_ascii_uppercase();
    if !matches!(
        (l, r),
        ('A', 'B') | ('B', 'A') | ('甲', '乙') | ('乙', '甲')
    ) {
        return None;
    }
    Some([
        (l, &text[left.get(0)?.end()..right.get(0)?.start()]),
        (r, &text[right.get(0)?.end()..]),
    ])
}

fn compare(text: &str, label: Option<char>) -> Option<Contrast> {
    if constrained(text) {
        return None;
    }
    let [(left, a), (right, b)] = options(text)?;
    if label.is_some_and(|c| c != left && c != right) {
        return None;
    }
    let second = label == Some(right);
    let mut out = Contrast {
        improved: 0,
        sacrificed: 0,
        second,
        b: matches!(label, Some('B' | '乙')),
        alternatives: [0; 16],
    };
    let mut fingerprint = Sha256::new();
    for (idx, m) in ATTRIBUTES.iter().enumerate() {
        match (m.value(a), m.value(b)) {
            (None, None) => (),
            (Some((x, xu)), Some((y, yu))) if xu == yu => {
                // Permuting options, choosing again or changing the
                // wording of the request cannot multiply one experiment.
                fingerprint.update([idx as u8]);
                fingerprint.update(xu.as_bytes());
                fingerprint.update(x.min(y).to_be_bytes());
                fingerprint.update(x.max(y).to_be_bytes());
                if (x - y).abs() <= x.max(y) * 1e-9 {
                    continue;
                }
                if (x < y) ^ m.high ^ second {
                    out.improved |= 1 << idx;
                } else {
                    out.sacrificed |= 1 << idx;
                }
            }
            _ => return None,
        }
    }
    out.alternatives
        .copy_from_slice(&fingerprint.finalize()[..16]);
    (out.improved != 0 && out.sacrificed != 0).then_some(out)
}

pub(super) fn observation(
    selection: &Selection<'_>,
    prior: Option<&str>,
) -> Option<(Advice, &'static str)> {
    let text = if selection.options.is_empty() {
        prior?
    } else {
        selection.options
    };
    Some((
        Advice::Tradeoff(compare(text, Some(selection.label))?),
        super::situation::identify(text)?,
    ))
}

pub(super) fn supports_candidate(rows: &[&Vote], factor: Advice) -> bool {
    let (choice, _, ready) = infer(rows);
    if ready {
        return choice == factor;
    }
    let Some(idx) = FACTORS.iter().position(|&f| f == factor) else {
        return false;
    };
    matches!(rows[0].advice,Advice::Tradeoff(c) if c.improved & (1<<idx) !=0)
}

pub(super) fn applies(advice: Advice, rows: &[&Vote], text: &str) -> bool {
    if selection(text).is_some() {
        return false;
    }
    let Some(data) = compare(text, None) else {
        return false;
    };
    let Some(idx) = FACTORS.iter().position(|a| *a == advice) else {
        return false;
    };
    let bit = 1u8 << idx;
    let rivals = if data.improved & bit != 0 {
        data.sacrificed
    } else if data.sacrificed & bit != 0 {
        data.improved
    } else {
        return false;
    };
    // Cheaper over faster doesn't imply cheaper over smaller. Only
    // generalize across trade-offs repeatedly made *against* these rivals.
    let mut evidence = HashSet::new();
    for vote in rows {
        let Advice::Tradeoff(choice) = vote.advice else {
            break;
        };
        if choice.improved & bit == 0 {
            break;
        }
        if choice.sacrificed & rivals == rivals {
            evidence.insert(choice.alternatives);
        }
    }
    evidence.len() >= 2
}

// Require a unique explanation for the recent sequence. If price and
// latency always improve together we know neither is the user's priority.
// A new counterexample immediately blocks the old explanation. Older
// evidence from before a consistent shift cannot veto all future learning.
pub(super) fn infer(rows: &[&Vote]) -> (Advice, usize, bool) {
    let mut possible = LIMIT;
    let mut distinct = HashSet::new();
    let mut positions = [0usize; 2];
    let mut labels = [0usize; 2];
    let mut accepted = None;
    for row in rows {
        let Advice::Tradeoff(c) = row.advice else {
            break;
        };
        if c.improved == 0 || c.sacrificed == 0 || c.sacrificed & c.improved != 0 {
            break;
        }
        let next = possible & c.improved;
        if next == 0 {
            break;
        }
        if distinct.insert(c.alternatives) {
            positions[usize::from(c.second)] += 1;
            labels[usize::from(c.b)] += 1;
            possible = next;
        }
        if possible.count_ones() == 1 && positions.iter().chain(&labels).all(|&n| n >= 2) {
            accepted = Some(FACTORS[possible.trailing_zeros() as usize]);
        }
    }
    (
        accepted.unwrap_or(Advice::Uncertain),
        distinct.len(),
        accepted.is_some(),
    )
}

pub(super) fn states_priority(text: &str) -> bool {
    static FACTOR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:月费|每月费用|时延|延迟|吞吐|磁盘占用|内存占用|响应时间|monthly (?:fee|price|cost)|latency|throughput|(?:disk|memory) (?:usage|footprint))").unwrap()
    });
    FACTOR.is_match(text)
}
