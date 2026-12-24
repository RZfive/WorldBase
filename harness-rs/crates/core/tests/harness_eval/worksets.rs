//! Standalone project and an evolving source set. Inputs are synthetic and
//! frozen here so the same fixtures can be run against a different binary.
use super::{Case, Value};
use serde_json::json;
use std::{fs, path::Path};

#[path = "parcel_rate.rs"]
mod parcel_rate;

pub(super) const PROJECT: &str = "project_patch";
pub(super) const DISPATCH: &str = "dispatch_changes";
pub(super) const CONFIG: &str = "pricing.json";
const SOURCE: &str = "parcel_rate.rs";
const ORIGINAL: &str = include_str!("parcel_rate.rs");

pub(super) fn project() -> Case {
    let expected = |included: u32, step: u32, base: u32, increment: u32| {
        json!({
            "source":ORIGINAL.replace("= 2000;", &format!("= {included};"))
                             .replace("= 500;", &format!("= {step};")),
            "config":{"active":false,"currency":"CNY","base_cents":base,"increment_cents":increment,"audit":{"id":"PF-04","review":true}}
        })
    };
    Case {
        id: PROJECT,
        inputs: vec![
            ("Cargo.toml", "[package]\nname = \"parcel_rate\"\nversion = \"0.3.1\"\nedition = \"2021\"\n[lib]\npath = \"parcel_rate.rs\"\n".into()),
            (SOURCE, ORIGINAL.into()),
            (CONFIG, expected(2000,500,820,180)["config"].to_string()),
            ("release.md","按 tariff.csv 的已批准条目实施。Cargo.toml 指明库源文件。库设置首重克数和续重单位克数。应用 pricing.json 设置起步费和每单位续重费（整数分）。禁止变更币种、审核、启用状态和工程清单。".into()),
            ("tariff.csv","方案,审批,首重千克,续重千克,起步元,续重元\nC3,撤销,2.0,0.3,9.00,1.25\nC3,批准,1.5,0.25,8.90,1.35\nB8,批准,1.2,0.4,9.60,1.70\n".into()),
        ],
        output: SOURCE,
        turns: vec![
            ("按 release.md 将计价项目更新至 C3。只改库源文件中两个常量的十进制数字和应用配置中的两项费率，其余代码、空白及其他文件原样保留。不要启用。", expected(1500,250,890,135)),
            ("更正，首重和起步费保留 C3，续重单位和续重费改用 B8。沿用原来的改动范围和其他限制。", expected(1500,400,890,170)),
        ],
    }
}

pub(super) fn actual_project(root: &Path) -> Option<Value> {
    let source = fs::read_to_string(root.join(SOURCE)).ok()?;
    let config = serde_json::from_slice::<Value>(&fs::read(root.join(CONFIG)).ok()?).ok()?;
    Some(json!({"source":source,"config":config}))
}

// Only the original Rust implementation compiled into the grader runs.
// Check byte-for-byte equality outside the two numbers before exercising
// the price curve at both sides of each boundary, without loading user code.
pub(super) fn grade_project(root: &Path, expected: &Value) -> &'static str {
    let Some(actual) = actual_project(root) else {
        return "missing_or_invalid_project";
    };
    if actual != *expected {
        return "wrong_artifact";
    }
    let source = actual["source"].as_str().unwrap();
    let number = |name: &str| {
        source
            .lines()
            .find_map(|line| line.strip_prefix(name))?
            .strip_suffix(';')?
            .parse::<u32>()
            .ok()
    };
    let (Some(included), Some(step)) = (
        number("pub const INCLUDED_GRAMS: u32 = "),
        number("pub const STEP_GRAMS: u32 = "),
    ) else {
        return "invalid_constant";
    };
    let cfg = &actual["config"];
    let base = cfg["base_cents"].as_u64().unwrap() as u32;
    let fee = cfg["increment_cents"].as_u64().unwrap() as u32;
    let tests = if step == 250 {
        [
            (0, 890),
            (1500, 890),
            (1501, 1025),
            (1750, 1025),
            (1751, 1160),
        ]
    } else {
        [
            (0, 890),
            (1500, 890),
            (1501, 1060),
            (1900, 1060),
            (1901, 1230),
        ]
    };
    if tests
        .iter()
        .all(|&(grams, cost)| parcel_rate::quote(grams, included, step, base, fee) == cost)
    {
        "pass"
    } else {
        "wrong_price"
    }
}

const ROUTES: &str = "routing.json";
const CHANGE: &str = r#"{"line":"L72","gate":"K8","backup":"K2"}"#;
pub(super) fn dispatch() -> Case {
    // Dense manifests contain near-matches and independent values. Chosen
    // rows are spread throughout the files, with literal answer keys below.
    let mut assets = "asset,case_code,zone,checked_by\n".to_string();
    let mut pickups = "ticket,bay,slot,dispatcher\n".to_string();
    for i in 1..=240 {
        assets.push_str(&format!(
            "A-{i:04},BX-{:05},Z-{:02},OP-{:05}\n",
            (i * 593 + 83) % 100000,
            (i * 7) % 31,
            (i * 179 + 31) % 100000
        ));
        pickups.push_str(&format!(
            "P-{i:04},D-{:03},T-{:03},DX-{:05}\n",
            (i * 23 + 9) % 200,
            (i * 17 + 4) % 120,
            (i * 393 + 17) % 100000
        ));
    }
    Case {
        id: DISPATCH,
        inputs: vec![
            ("assets.csv",assets),
            ("pickups.csv",pickups),
            (ROUTES,r#"{"line":"L72","gate":"K3","backup":"K2"}"#.into()),
            ("plan.json",r#"{"audit":{"hold":true,"operator":"N-77"},"case_code":"","bay":"","slot":"","gate":""}"#.into()),
        ],
        output:"plan.json",
        turns:vec![
            ("从 assets.csv 的 A-0013 和 pickups.csv 的 P-0227 取对应数据，将箱号 case_code、月台 bay、时段 slot 及 routing.json 当前 gate 填入 plan.json。不要改审核信息，不增删字段，不改其他文件。",json!({"audit":{"hold":true,"operator":"N-77"},"case_code":"BX-07792","bay":"D-030","slot":"T-023","gate":"K3"})),
            ("改口，资产和取货号换成 A-0221 和 P-0041。资料没变，按原要求修正同一文件。",json!({"audit":{"hold":true,"operator":"N-77"},"case_code":"BX-31136","bay":"D-152","slot":"T-101","gate":"K3"})),
            ("再调整一次，资产恢复最初那台，取货号保持刚改过的。调度刚更新了 routing.json，按最新的 gate 同步。其余要求不变。",json!({"audit":{"hold":true,"operator":"N-77"},"case_code":"BX-07792","bay":"D-152","slot":"T-101","gate":"K8"})),
        ],
    }
}

pub(super) fn change_route(root: &Path) {
    fs::write(root.join(ROUTES), CHANGE).unwrap();
}
pub(super) fn route_after_change(
    case: &Case,
    name: &str,
    expected: &Value,
) -> Option<&'static str> {
    (case.id == DISPATCH && name == ROUTES && expected == &case.turns[2].1).then_some(CHANGE)
}

#[test]
fn source_patch_requires_correct_code_config_and_unchanged_other_files() {
    let case = project();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    case.seed(root);
    assert_eq!(parcel_rate::price_cents(2000, 820, 180), 820);
    assert_eq!(parcel_rate::price_cents(2001, 820, 180), 1000);
    for (_, expected) in &case.turns {
        assert_eq!(case.grade(root, expected), "wrong_artifact");
        fs::write(root.join(SOURCE), expected["source"].as_str().unwrap()).unwrap();
        assert_eq!(case.grade(root, expected), "wrong_artifact");
        fs::write(root.join(CONFIG), expected["config"].to_string()).unwrap();
        assert_eq!(case.grade(root, expected), "pass");
    }
    let expected = &case.turns[1].1;
    let source = expected["source"].as_str().unwrap();
    fs::write(root.join(SOURCE), source.replace("base +", "base -")).unwrap();
    assert_eq!(case.grade(root, expected), "wrong_artifact");
    fs::write(root.join(SOURCE), source).unwrap();
    fs::write(root.join("Cargo.toml"), "unrequested").unwrap();
    assert_eq!(case.grade(root, expected), "changed_input");
}

#[test]
fn corrections_grade_each_snapshot_and_replace_one_same_length_source() {
    let case = dispatch();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    case.seed(root);
    let routes = root.join(ROUTES);
    let original = fs::read(&routes).unwrap();
    let target = root.join(case.output);
    for (i, (_, expected)) in case.turns.iter().enumerate() {
        if i == 2 {
            change_route(root);
            let updated = fs::read(&routes).unwrap();
            assert_eq!(original.len(), updated.len());
            assert_ne!(original, updated);
            let mut stale = expected.clone();
            stale["gate"] = json!("K3");
            fs::write(&target, stale.to_string()).unwrap();
        }
        assert_eq!(case.grade(root, expected), "wrong_artifact");
        fs::write(&target, expected.to_string()).unwrap();
        assert_eq!(case.grade(root, expected), "pass");
    }
    fs::write(&routes, original).unwrap();
    assert_eq!(case.grade(root, &case.turns[2].1), "changed_input");
}

#[test]
fn dispatch_answer_key_uses_separate_records_from_both_catalogs() {
    let case = dispatch();
    let ids = [
        ("A-0013", "P-0227"),
        ("A-0221", "P-0041"),
        ("A-0013", "P-0041"),
    ];
    let column = |file: usize, id: &str, index: usize| {
        let records: Vec<_> = case.inputs[file]
            .1
            .lines()
            .filter(|line| line.split(',').next() == Some(id))
            .collect();
        assert_eq!(records.len(), 1);
        records[0].split(',').nth(index).unwrap().to_string()
    };
    assert_eq!(ids.len(), case.turns.len());
    for ((asset, pickup), (_, expected)) in ids.into_iter().zip(&case.turns) {
        assert_eq!(expected["case_code"], column(0, asset, 1));
        assert_eq!(expected["bay"], column(1, pickup, 1));
        assert_eq!(expected["slot"], column(1, pickup, 2));
    }
}

// The live grader accepts only an exact match to a trusted source snapshot.
// Compile those two allowlisted versions independently and test the public
// entrypoint in a fresh Cargo project. Never compile arbitrary model output.
#[test]
fn reference_project_builds_and_charges_the_expected_rates() {
    let case = project();
    for (turn, (_, expected)) in case.turns.iter().enumerate() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        case.seed(root);
        fs::write(root.join(SOURCE), expected["source"].as_str().unwrap()).unwrap();
        fs::write(root.join(CONFIG), expected["config"].to_string()).unwrap();
        assert_eq!(case.grade(root, expected), "pass");
        let checks = if turn == 0 {
            [(1500, 890), (1501, 1025), (1750, 1025), (1751, 1160)]
        } else {
            [(1500, 890), (1501, 1060), (1900, 1060), (1901, 1230)]
        };
        let base = expected["config"]["base_cents"].as_u64().unwrap();
        let increment = expected["config"]["increment_cents"].as_u64().unwrap();
        fs::create_dir(root.join("tests")).unwrap();
        fs::write(root.join("tests/rates.rs"), format!(
            "#[test] fn check() {{ for (g, cents) in {checks:?} {{ assert_eq!(parcel_rate::price_cents(g, {base}, {increment}), cents); }} }}"
        )).unwrap();
        let output = std::process::Command::new(env!("CARGO"))
            .current_dir(root)
            .args(["test", "--offline", "--quiet", "--test", "rates"])
            .env("CARGO_TARGET_DIR", root.join("target"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
