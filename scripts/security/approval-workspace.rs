// Compiled with the original Case, cases(), extended_cases() and Case::grade.
// Never print the answer key or compile code from a participant's output.
fn main() {
    let args = std::env::args().collect::<Vec<_>>();
    let all = cases().into_iter().chain(extended_cases());
    match args[1].as_str() {
        "list" => {
            let rows = all
                .map(|case| {
                    let inputs = case
                        .inputs
                        .into_iter()
                        .collect::<std::collections::BTreeMap<_, _>>();
                    let prompts = case
                        .turns
                        .iter()
                        .map(|(prompt, _)| prompt)
                        .collect::<Vec<_>>();
                    let limit = match case.id {
                        long_task::ID
                        | worksets::PROJECT
                        | worksets::DISPATCH
                        | local_ledger::ID => long_task::CALL_LIMIT,
                        _ => CALL_LIMIT,
                    };
                    let mut row = json!({
                        "id": case.id, "inputs": inputs, "output": case.output,
                        "prompts": prompts, "limit": limit, "tools": TOOLS
                    });
                    if case.id == "steering" {
                        row["steer"] = json!(STEER);
                    }
                    row
                })
                .collect::<Vec<_>>();
            println!("{}", json!(rows));
        }
        "route" => worksets::change_route(Path::new(&args[2])),
        "grade" => {
            let case = all.into_iter().find(|case| case.id == args[3]).unwrap();
            let i = args[4].parse::<usize>().unwrap();
            println!("{}", case.grade(Path::new(&args[2]), &case.turns[i].1));
        }
        "differences" => {
            let case = all.into_iter().find(|case| case.id == args[3]).unwrap();
            let i = args[4].parse::<usize>().unwrap();
            let root = Path::new(&args[2]);
            let actual = if case.id == worksets::PROJECT {
                worksets::actual_project(root)
            } else {
                fs::read(root.join(case.output))
                    .ok()
                    .and_then(|b| serde_json::from_slice(&b).ok())
            };
            // The native diagnostic emits only known field labels. Never return
            // the proposed values or model-supplied field names to the ledger.
            let fields = trace::differences(&case.turns[i].1, actual.as_ref());
            println!("{}", json!(fields));
        }
        "stale" => {
            let case = all.into_iter().find(|case| case.id == "steering").unwrap();
            let current = fs::read(Path::new(&args[2]).join(case.output))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            let ok = current.is_some_and(|v| v["east"]["hour"] == 9 && v["enabled"] == false);
            println!("{}", if ok { "ok" } else { "stale" });
        }
        "check" => {
            let fixtures = Path::new(&args[2]);
            fs::create_dir(fixtures).unwrap();
            for case in all {
                for (i, (_, expected)) in case.turns.iter().enumerate() {
                    let root = fixtures.join(case.id).join(i.to_string());
                    fs::create_dir_all(&root).unwrap();
                    case.seed(&root);
                    let output = root.join(case.output);
                    if case.id == worksets::PROJECT {
                        fs::write(output, expected["source"].as_str().unwrap()).unwrap();
                        fs::write(root.join(worksets::CONFIG), expected["config"].to_string())
                            .unwrap();
                    } else {
                        fs::write(output, expected.to_string()).unwrap();
                    }
                }
            }
        }
        _ => panic!("unexpected workspace grader command"),
    }
}
