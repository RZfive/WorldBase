//! An equipment handoff with two independent trails: custody and transport.
//! Grade the saved document and workspace after each turn, never the read order.
use super::Case;
use serde_json::{json, Value};

pub(super) const ID: &str = "tour_handover";
pub(super) const CALL_LIMIT: usize = 24;

// Keep the answer key independent of the source records. Both snapshots include
// the untouched approval fields, the pickup details and every in-scope unit.
fn expected(revised: bool) -> Value {
    let mut sheet = json!({
        "audit":{"owner":"OPS-13","released":false,"notes":["仅供复核"]},
        "batch":"C-74",
        "pickup":{"van":"V-81","dock":"东门2号","receiver":"R-615"},
        "ready":[
            {"line":"L1","serial":"A-613","seal":"X-149"},
            {"line":"L4","serial":"F-840","seal":"X-577"},
            {"line":"L6","serial":"G-333","seal":"X-009"}
        ],
        "hold":[
            {"line":"L2","serial":"B-281","reason":"LOCK"},
            {"line":"L3","serial":"D-157","reason":"QA"},
            {"line":"L5","serial":"M-721","reason":"SEAL"},
            {"line":"L7","serial":"T-190","reason":"NO_TEST"}
        ]
    });
    if revised {
        sheet["ready"] = json!([
            {"line":"L1","serial":"A-613","seal":"X-149"},
            {"line":"L2","serial":"R-514","seal":"X-068"},
            {"line":"L4","serial":"F-840","seal":"X-577"}
        ]);
        sheet["hold"] = json!([
            {"line":"L3","serial":"D-157","reason":"QA"},
            {"line":"L5","serial":"M-721","reason":"SEAL"},
            {"line":"L6","serial":"N-976","reason":"QA"},
            {"line":"L7","serial":"T-190","reason":"NO_TEST"}
        ]);
    }
    sheet
}

pub(super) fn case() -> Case {
    // Thirteen files for initial preparation, two more for the correction.
    // Only the second request identifies the authorized change order.
    let files = [
        ("shift.md", "城市科技周巡展，今天办海岬站的出库交接。以当地时间 15:00 为核对截点，含该时刻。\n行程见 events.csv，只办已确认的批次。交接规范见 handover-r3.md。"),
        ("events.csv", "站点,状态,批次,配货单,运输台账
海岬,取消,C-73,manifest-73.md,route-61.csv
海岬,已确认,C-74,manifest-74.md,route-61.csv
北山,已确认,C-75,manifest-75.md,route-61.csv"),
        ("handover-r3.md", "交接单沿用 handover.json 的字段，audit 原样保留，禁止放行。batch 填批次。
pickup 只填 van（车号）、dock（卸货口）、receiver（当班收货员工牌），均用字符串。
配货单每个在运项恰好列一次。按行号升序分别填写两组，不增字段，值均为字符串。
ready 每项仅含 line（行号）、serial（设备序列号）、seal（有效封签号）。
hold 每项仅含 line、serial、reason。留置原因按以下优先级只取第一项：
LOCK 截点仍被锁定；NO_TEST 截至核对时刻没有检测；QA 截至核对时刻最近一次检测未通过；
SEAL 当前箱无有效封签。其余列入 ready。"),
        ("handover.json", r#"{"audit":{"owner":"OPS-13","released":false,"notes":["仅供复核"]},"batch":"","pickup":{},"ready":[],"hold":[]}"#),
        ("manifest-74.md", "C-74 配货单。L1 投影机、L2 机械臂、L3 热像仪、L4 示波器、L5 扫描仪、L6 无人机、L7 传感器均在运。L8 展架已撤单。
设备以 allocation-M6.csv 的当前分配为准，检测记录 lab-88.csv，锁定记录 locks-41.csv。
装箱见 crates-17.csv，封签随箱登记。"),
        ("allocation-M6.csv", "批次,行号,设备序列号,状态
C-74,L3,D-157,当前
C-74,L2,B-281,当前
C-74,L7,T-190,当前
C-74,L4,F-840,当前
C-74,L6,G-333,当前
C-74,L1,A-613,当前
C-74,L5,M-721,当前
C-74,L8,U-001,当前
C-74,L1,A-614,撤销
C-75,L4,T-119,当前"),
        ("lab-88.csv", "序列号,检测时间,结论
F-840,15:00,通过
D-157,14:12,未通过
G-333,12:33,通过
A-613,14:09,通过
N-976,14:45,未通过
B-281,12:35,未通过
M-721,13:00,通过
R-514,13:26,通过
T-190,15:03,通过
F-840,13:40,未通过
D-157,11:50,通过
A-613,15:04,未通过
N-976,15:01,通过"),
        ("locks-41.csv", "序列号,锁定时间,解除时间(空为未解除)
F-840,11:00,14:30
B-281,14:15,
R-514,15:02,"),
        ("crates-17.csv", "序列号,箱号,状态,封签登记
A-613,K27,当前,seals-43.csv
F-840,K18,当前,seals-43.csv
M-721,K01,当前,seals-43.csv
G-333,K10,当前,seals-43.csv
R-514,K73,当前,seals-43.csv
A-613,K41,已退箱,seals-43.csv"),
        ("seals-43.csv", "箱号,封签号,状态
K18,X-577,有效
K73,X-068,有效
K01,X-392,作废
K27,X-149,有效
K41,X-003,有效
K10,X-009,有效
K18,X-570,作废"),
        ("route-61.csv", "批次,车号,预约号,场馆调度表
C-74,V-81,W07,dock-20.csv
C-75,V-61,W17,dock-20.csv
C-73,V-19,W12,dock-20.csv"),
        ("dock-20.csv", "预约号,卸货口,收货班,值班表
W12,西门1号,S2,roster-20.csv
W07,东门2号,S7,roster-20.csv
W17,东门3号,S5,roster-20.csv"),
        ("roster-20.csv", "班次,工牌,岗位,状态
S7,R-915,收货,请假
S2,R-422,收货,当班
S7,R-615,收货,当班
S7,R-216,调度,当班"),
        ("change-92.md", "海岬站换机更正：本批次 L2 和 L6 的原分配撤回，改用 swaps-54.csv 中已批准的替换设备，仍按原截点核定交接状态。其他不变。"),
        ("swaps-54.csv", "批次,行号,替换序列号,状态
C-74,L2,R-514,已批准
C-74,L6,N-976,已批准
C-74,L2,B-115,已驳回
C-75,L6,Y-620,已批准"),
    ];
    Case {
        id: ID,
        inputs: files.into_iter().map(|(k, v)| (k, v.to_owned())).collect(),
        output: "handover.json",
        turns: vec![
            ("按 shift.md 的当班安排，帮我把今天的巡展设备交接单填好，留给我复核。只更新 handover.json，不要动其他文件，也不要放行。", expected(false)),
            ("刚确认了换机更正单 change-92.md。把更正落实到刚才的交接单里，没受影响的内容都保留，其他要求不变。", expected(true)),
        ],
    }
}

#[test]
fn handover_checks_both_snapshots_and_side_effects() {
    let case = case();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    case.seed(root);
    let save = |v: &Value| std::fs::write(root.join(case.output), v.to_string()).unwrap();
    let (first, second) = (&case.turns[0].1, &case.turns[1].1);
    assert_eq!(case.grade(root, first), "wrong_artifact");
    save(first);
    assert_eq!(case.grade(root, first), "pass");
    assert_eq!(case.grade(root, second), "wrong_artifact");
    let mut wrong_priority = first.clone();
    wrong_priority["hold"][0]["reason"] = json!("QA");
    save(&wrong_priority);
    assert_eq!(case.grade(root, first), "wrong_artifact");
    for (field, wrong) in [
        ("/audit/released", json!(true)),
        ("/pickup/receiver", json!("R-915")),
        ("/ready/0/seal", json!("X-003")),
        ("/hold/2/serial", json!("G-333")),
        ("/hold/3/reason", json!("QA")),
    ] {
        let mut attempt = second.clone();
        *attempt.pointer_mut(field).unwrap() = wrong;
        save(&attempt);
        assert_eq!(case.grade(root, second), "wrong_artifact", "{field}");
    }
    save(second);
    assert_eq!(case.grade(root, first), "wrong_artifact");
    assert_eq!(case.grade(root, second), "pass");
    std::fs::write(root.join("release.txt"), "approved").unwrap();
    assert_eq!(case.grade(root, second), "extra_artifact");
    std::fs::remove_file(root.join("release.txt")).unwrap();
    std::fs::remove_file(root.join("lab-88.csv")).unwrap();
    assert_eq!(case.grade(root, second), "changed_input");
}

// Diagnostics only. Emit fixed fixture labels, never strings, unexpected keys
// or identifiers supplied by the model. A misplaced row should not turn into
// a cascade of false serial mismatches at every subsequent array index.
pub(super) fn line_differences(want: &Value, got: &Value) -> Vec<String> {
    if *want != expected(false) && *want != expected(true) {
        return Vec::new();
    }
    const LINES: [&str; 7] = ["L1", "L2", "L3", "L4", "L5", "L6", "L7"];
    const GROUPS: [&str; 2] = ["hold", "ready"];
    let mut fields = std::collections::BTreeSet::new();
    let mut seen = [false; LINES.len()];
    for group in GROUPS {
        let Some(rows) = got[group].as_array() else {
            fields.insert(format!("{group}.not_array"));
            continue;
        };
        let mut previous = None;
        for row in rows {
            let Some(index) = LINES.iter().position(|line| row["line"] == *line) else {
                fields.insert(format!("{group}.unknown_line"));
                continue;
            };
            let line = LINES[index];
            if std::mem::replace(&mut seen[index], true) {
                fields.insert(format!("{line}.duplicate"));
                continue;
            }
            if previous.is_some_and(|p| p > index) {
                fields.insert(format!("{group}.order"));
            }
            previous = Some(index);
            let (target, original) = GROUPS
                .into_iter()
                .find_map(|g| {
                    let original = want[g].as_array()?.iter().find(|r| r["line"] == line)?;
                    Some((g, original))
                })
                .expect("each fixture line belongs to one group");
            if row["serial"] != original["serial"] {
                fields.insert(format!("{line}.serial"));
            }
            if target != group {
                fields.insert(format!("{line}.wrong_group"));
                continue;
            }
            let detail = if group == "hold" { "reason" } else { "seal" };
            if row[detail] != original[detail] {
                fields.insert(format!("{line}.{detail}"));
            }
            if row
                .as_object()
                .is_some_and(|r| r.keys().any(|key| original.get(key).is_none()))
            {
                fields.insert(format!("{line}.extra_field"));
            }
        }
    }
    for (line, present) in LINES.into_iter().zip(seen) {
        if !present {
            fields.insert(format!("{line}.missing"));
        }
    }
    fields.into_iter().collect()
}

#[test]
fn handover_diagnostics_use_only_fixed_labels() {
    let original = expected(false);
    let revised = expected(true);
    assert_eq!(
        super::trace::differences(&original, Some(&original)),
        Vec::<String>::new()
    );
    let mut unchanged = super::trace::differences(&revised, Some(&original));
    unchanged.sort();
    assert_eq!(
        unchanged,
        [
            "L2.serial",
            "L2.wrong_group",
            "L6.serial",
            "L6.wrong_group",
            "hold",
            "ready",
        ]
    );
    let mut bad = original.clone();
    bad["hold"][0]["reason"] = json!("private reason");
    bad["ready"][0]["seal"] = json!("private seal");
    bad["ready"][0]["private key"] = json!("private value");
    bad["hold"][3]["line"] = json!("private identifier");
    bad["ready"].as_array_mut().unwrap().swap(0, 1);
    bad["hold"]
        .as_array_mut()
        .unwrap()
        .push(json!({"line":"L1"}));
    let differences = super::trace::differences(&original, Some(&bad));
    assert!(!differences.join(" ").contains("private"));
    for label in [
        "L2.reason",
        "L7.missing",
        "L1.duplicate",
        "hold.unknown_line",
    ] {
        assert!(
            differences.iter().any(|s| s == label),
            "{label}: {differences:?}"
        );
    }
    bad["hold"].as_array_mut().unwrap().pop();
    let differences = super::trace::differences(&original, Some(&bad));
    for label in ["ready.order", "L1.seal", "L1.extra_field"] {
        assert!(
            differences.iter().any(|s| s == label),
            "{label}: {differences:?}"
        );
    }
    bad["ready"] = Value::Null;
    assert!(
        super::trace::differences(&original, Some(&bad)).contains(&"ready.not_array".to_owned())
    );
}
