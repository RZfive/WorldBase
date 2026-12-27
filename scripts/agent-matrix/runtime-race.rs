//! Compiled by runtime_race.py against the exact libraries from a CLI build.
//! No test doubles, network, package install, or prompts.
use std::env;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Barrier;
use std::thread;
use tokio::process::Command;
use worldbase_project_runtime::apply_command_runtime_environment;

const BUILDERS: usize = 4;
const READERS: usize = 3;
const PER_READER: usize = 100;
const MAX_PREPARES: usize = 6000;
const SCRIPT: &str = r#"node -e "process.stdout.write('x'.repeat(21000));process.exitCode=3""#;

fn prepare(root: &Path) -> Command {
    let mut command = Command::new("/bin/sh");
    command.current_dir(root).args(["-c", SCRIPT]);
    apply_command_runtime_environment(&mut command, root, None).unwrap();
    command
}

fn main() {
    let root = env::current_dir().unwrap();
    let first = prepare(&root);
    let path = first
        .as_std()
        .get_envs()
        .find_map(|(k, v)| if k == "PATH" { v } else { None })
        .unwrap();
    let dir = env::split_paths(path).next().unwrap();
    assert_eq!(dir.parent().unwrap(), root);
    let node = dir.join("node");
    let expected = fs::read(&node).unwrap();
    assert!(expected.starts_with(b"#!/bin/sh\nexec "));
    let start = Barrier::new(BUILDERS + READERS);
    let pending = AtomicUsize::new(READERS);
    thread::scope(|scope| {
        for worker in 0..BUILDERS {
            let (start, pending, root, node, expected) =
                (&start, &pending, &root, &node, &expected);
            scope.spawn(move || {
                start.wait();
                let mut tries = 0;
                let mut changed = 0;
                for _ in 0..MAX_PREPARES {
                    if pending.load(Ordering::Acquire) == 0 {
                        break;
                    }
                    let _ = prepare(root);
                    tries += 1;
                    if fs::read(node).as_ref().ok() != Some(expected) {
                        changed += 1;
                    }
                }
                println!("builder\t{worker}\t{tries}\t{changed}");
            });
        }
        for worker in 0..READERS {
            let (start, pending, root) = (&start, &pending, &root);
            scope.spawn(move || {
                start.wait();
                let expected_out = vec![b'x'; 21000];
                for i in 0..PER_READER {
                    let output = prepare(root).as_std_mut().output().unwrap();
                    println!(
                        "reader\t{worker}\t{i}\t{}\t{}\t{}\t{}",
                        output.status.code().unwrap_or(-1),
                        output.stdout.len(),
                        output.stderr.len(),
                        u8::from(output.stdout == expected_out)
                    );
                }
                pending.fetch_sub(1, Ordering::Release);
            });
        }
    });
}
