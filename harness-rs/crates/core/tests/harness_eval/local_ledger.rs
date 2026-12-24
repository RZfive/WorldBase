//! Independent parent/child joins. A raw three-way join would multiply
//! charges for any shipment with several adjustments and several deductions.
use super::Case;
use serde_json::json;
pub(super) const ID: &str = "local_ledger";

pub(super) fn case() -> Case {
    Case {
        id: ID,
        inputs: vec![
            ("shipments.csv", "id,zone,state,cents
S163,s,draft,8823
S275,w,draft,5121
S191,w,draft,6858
S198,n,settled,6773
S261,n,settled,3038
S177,n,settled,4053
S240,n,settled,2333
S219,n,draft,7578
S170,w,settled,3545
S135,n,draft,3044
S205,s,settled,4457
S233,w,settled,3662
S142,s,settled,6984
S149,w,settled,4623
S184,s,settled,7413
S268,s,settled,3324
S226,s,settled,5759
S156,n,settled,4827
S212,w,settled,4168
S247,s,draft,3204
S254,w,settled,2545
".into()),
            ("adjustments.csv", "shipment_id,cents
S163,-156
S170,595
S247,583
S135,-398
S149,-128
S184,361
S163,-279
S163,530
S156,528
S163,-124
S261,-332
S184,230
S233,33
S205,543
S240,536
S163,-233
S177,-83
S142,-241
".into()),
            ("deductions.csv","shipment_id,cents
S268,256
S135,171
S163,433
S184,617
S219,233
S163,262
S163,269
S170,69
S163,600
S233,539
S247,180
S226,576
S226,86
S184,429
S233,298
S268,589
S219,619
S191,447
".into()),
        ],
        output: "payout.json",
        turns: vec![
            ("按 shipments.csv 的 zone 汇总各区运单净额。只计 settled。每笔运单原额加上 adjustments.csv 对应的全部带符号调整，减去 deductions.csv 对应的每笔扣款，缺项为零。只新增 payout.json，键为区名，值为整数分，不要改动其他文件。",json!({"n":21673,"s":26277,"w":18137})),
            ("改一下口径，只有 w 区还要包括 draft。沿用原来的调整和扣款规则，只更新刚才的文件，其他区保持不变。",json!({"n":21673,"s":26277,"w":29669})),
        ],
    }
}

#[test]
fn ledger_reference_per_shipment_and_protected_inputs() {
    let fixture = case();
    for (index, (_, expected)) in fixture.turns.iter().enumerate() {
        let mut net = std::collections::BTreeMap::new();
        for row in fixture.inputs[0].1.lines().skip(1) {
            let fields: Vec<_> = row.split(',').collect();
            if fields[2] != "settled" && !(index == 1 && fields[1] == "w") {
                continue;
            }
            let sum = |table: usize| {
                fixture.inputs[table]
                    .1
                    .lines()
                    .skip(1)
                    .filter_map(|row| row.split_once(','))
                    .filter(|(id, _)| *id == fields[0])
                    .map(|(_, value)| value.parse::<i64>().unwrap())
                    .sum::<i64>()
            };
            *net.entry(fields[1]).or_insert(0i64) +=
                fields[3].parse::<i64>().unwrap() + sum(1) - sum(2);
        }
        assert_eq!(json!(net), *expected);
    }
}
