// Standalone benchmark of a rejected edit. Compile with rustc -O on the same host.
#[rustfmt::skip]
#[path = "../../harness-rs/crates/tools/src/edit_match.rs"]
#[allow(dead_code)]
mod edit_match;
use edit_match::{apply_edit, EditFailure};
use std::{hint::black_box, time::Instant};

fn workload(name: &str) -> (String, String, usize) {
    match name {
        "csv" => {
            let row = |n: usize| {
                format!(
                    "sales_{n:04},北区,2026,{},retail,reviewed",
                    (0..256)
                        .map(|i| (n * i % 1009).to_string())
                        .collect::<Vec<_>>()
                        .join(",")
                )
            };
            let data = (1..=256).map(row).collect::<Vec<_>>().join("\r\n");
            (data, row(187) + "_stale", 187)
        }
        "source" => {
            let row = |n| {
                format!("    return recalc(BatchId({n:06}), rates, current_version, region, day);")
            };
            (
                (1..=4096).map(row).collect::<Vec<_>>().join("\n"),
                row(3832) + " // moved",
                3832,
            )
        }
        "block" => {
            let row = |n| format!("    fn check_{n:04}(input: &str) -> Result<usize> {{");
            (
                (1..=4096).map(row).collect::<Vec<_>>().join("\n"),
                row(219) + "\n        validate(input)",
                219,
            )
        }
        "document" => {
            let row = |n| {
                format!(
                    "・字幕第{n:04}段，{}，需复核。",
                    "核对机位与时间、地点🌗".repeat(20)
                )
            };
            (
                (1..=512).map(row).collect::<Vec<_>>().join("\n"),
                row(311) + "旧",
                311,
            )
        }
        _ => unreachable!(),
    }
}

fn main() {
    for name in ["csv", "source", "block", "document"] {
        let (text, old, line) = workload(name);
        let probe = || {
            let error = apply_edit(black_box(&text), black_box(&old), "x", false).unwrap_err();
            let EditFailure::NotFound { hint: Some(hint) } = error else {
                panic!()
            };
            assert!(
                hint.starts_with(&format!("Closest match is near line {line}:")),
                "{hint}"
            );
            black_box(hint);
        };
        probe();
        let samples = (0..5)
            .map(|_| {
                let start = Instant::now();
                probe();
                start.elapsed().as_micros()
            })
            .collect::<Vec<_>>();
        println!(
            "{{\"case\":\"{name}\",\"bytes\":{},\"needle\":{},\"line\":{line},\"us\":{samples:?}}}",
            text.len(),
            old.len()
        );
    }
}
