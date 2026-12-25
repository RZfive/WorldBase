#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const ADAPTER_TEMPLATE = path.join(
  SCRIPT_DIR,
  "opencode-bench-worldbase-adapter.ts",
);
const DEFAULT_BENCH_DIR = path.join(REPO_ROOT, ".tmp", "opencode-bench");
const DEFAULT_RESULTS_DIR = path.join(
  REPO_ROOT,
  ".tmp",
  "opencode-bench-results",
);
const DEFAULT_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
const DEFAULT_E2E_MODEL = "deepseek-v4.1-flash";
const DEFAULT_AGENT_MODEL = "opencode-go/deepseek-v4.1-flash";
const SAMPLE_TASK = "_sample";

function usage() {
  return `Usage: node scripts/opencode-bench-worldbase.mjs [options]

Options:
  --prepare               Prepare the opencode-bench clone, inject the worldbase adapter, ensure the CLI binary
  --task <id|all>         Run one task id (repeatable or comma-separated) or all tasks
  --model <id>            Agent model id registered by the worldbase adapter (default: ${DEFAULT_AGENT_MODEL})
  --list-tasks            List available task ids from the clone
  --summarize             Aggregate existing result JSON files in the results directory
  --build                 Force cargo build of worldbase-cli before running
  --skip-build            Do not build even if the worldbase binary is missing
  --help                  Show this help

Environment:
  OPENCODE_API_KEY        Judge/Zen API key
  WORLDBASE_E2E_API_KEY   Tested model API key (falls back to OPENCODE_API_KEY)
  WORLDBASE_E2E_BASE_URL  Provider base URL (default: ${DEFAULT_BASE_URL})
  WORLDBASE_E2E_MODEL     Tested model id (default: ${DEFAULT_E2E_MODEL})
  WORLDBASE_BENCH_BIN     worldbase binary override (default: harness-rs/target/debug/worldbase)
  WORLDBASE_BENCH_DIR     Clone directory (default: .tmp/opencode-bench)
  WORLDBASE_BENCH_RESULTS_DIR  Result directory (default: .tmp/opencode-bench-results)
  WORLDBASE_BENCH_SOURCE  Existing local opencode-bench clone used to seed WORLDBASE_BENCH_DIR`;
}

function parseArgs(argv) {
  const options = {
    prepare: false,
    summarize: false,
    listTasks: false,
    build: false,
    skipBuild: false,
    help: false,
    tasks: [],
    model:
      process.env.WORLDBASE_BENCH_AGENT_MODEL?.trim() || DEFAULT_AGENT_MODEL,
  };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (!value) throw new Error(`${flag} requires a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--prepare") {
      options.prepare = true;
    } else if (arg === "--summarize") {
      options.summarize = true;
    } else if (arg === "--list-tasks") {
      options.listTasks = true;
    } else if (arg === "--build") {
      options.build = true;
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--task") {
      const value = takeValue(index, arg);
      index += 1;
      options.tasks.push(
        ...value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      );
    } else if (arg.startsWith("--task=")) {
      options.tasks.push(
        ...arg
          .slice("--task=".length)
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      );
    } else if (arg === "--model") {
      options.model = takeValue(index, arg);
      index += 1;
    } else if (arg.startsWith("--model=")) {
      options.model = arg.slice("--model=".length);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if (options.build && options.skipBuild) {
    throw new Error("--build and --skip-build cannot be combined");
  }
  return options;
}

function resolveFromRepo(value, fallback) {
  const raw = value?.trim();
  if (!raw) return fallback;
  return path.resolve(REPO_ROOT, raw);
}

function resolveBinary() {
  const configured = process.env.WORLDBASE_BENCH_BIN?.trim();
  if (configured) return path.resolve(REPO_ROOT, configured);
  return path.join(REPO_ROOT, "harness-rs", "target", "debug", "worldbase");
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${command} failed (${code !== null ? `code ${code}` : `signal ${signal}`})`,
          ),
        );
      }
    });
  });
}

async function ensureBinary(options) {
  const binary = resolveBinary();
  if (options.skipBuild) {
    if (!existsSync(binary)) {
      throw new Error(
        `worldbase binary not found at ${binary}; run without --skip-build or set WORLDBASE_BENCH_BIN`,
      );
    }
    return binary;
  }
  if (options.build || !existsSync(binary)) {
    console.log("[worldbase-bench] building worldbase-cli...");
    await runCommand(
      "cargo",
      ["build", "--manifest-path", "harness-rs/Cargo.toml", "-p", "worldbase-cli"],
      { cwd: REPO_ROOT },
    );
  }
  if (!existsSync(binary)) {
    throw new Error(`worldbase binary not found after build: ${binary}`);
  }
  return binary;
}

function findSourceClone() {
  const candidates = [
    process.env.WORLDBASE_BENCH_SOURCE?.trim(),
    process.env.OPENCODE_BENCH_SOURCE?.trim(),
    path.join(os.tmpdir(), "opencode", "opencode-bench"),
    path.join("/tmp", "opencode", "opencode-bench"),
    path.join(os.homedir(), "opencode-bench"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const resolved = path.resolve(REPO_ROOT, candidate);
    if (
      existsSync(path.join(resolved, "cli.ts")) &&
      existsSync(path.join(resolved, "src")) &&
      existsSync(path.join(resolved, "src", "tasks"))
    ) {
      return resolved;
    }
  }
  return undefined;
}

async function copyLocalClone(source, target) {
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, {
    recursive: true,
    filter: (entry) => {
      const base = path.basename(entry);
      return base !== "node_modules" && base !== ".git" && base !== "dist";
    },
  });
  const sourceModules = path.join(source, "node_modules");
  const targetModules = path.join(target, "node_modules");
  if (existsSync(sourceModules) && !existsSync(targetModules)) {
    await symlink(
      sourceModules,
      targetModules,
      process.platform === "win32" ? "junction" : "dir",
    );
  }
}

async function patchIndex(indexPath) {
  let text = await readFile(indexPath, "utf8");
  for (const agent of ["opencode", "codex", "claude-code"]) {
    const escaped = agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const importPattern = new RegExp(
      `^import \\* as [A-Za-z0-9_]+ from "\\./${escaped}\\.js";\\r?\\n`,
      "m",
    );
    text = text.replace(importPattern, "");
  }
  if (!text.includes('from "./worldbase.js"')) {
    const loggerImport = 'import { Logger } from "../util/logger.js";';
    if (!text.includes(loggerImport)) {
      throw new Error(
        "unexpected opencode-bench agents/index.ts layout: missing Logger import",
      );
    }
    text = text.replace(
      loggerImport,
      `import * as worldbaseAgent from "./worldbase.js";\n${loggerImport}`,
    );
  }
  if (!text.includes("loadedOpencodeAgent")) {
    const loggerImport = 'import { Logger } from "../util/logger.js";';
    if (!text.includes(loggerImport)) {
      throw new Error(
        "unexpected opencode-bench agents/index.ts layout: missing Logger import",
      );
    }
    text = text.replace(
      loggerImport,
      `${loggerImport}\n\nconst loadedOpencodeAgent =\n  process.env.BENCH_AGENT === "worldbase"\n    ? undefined\n    : await import("./opencode.js");`,
    );
  }
  if (!text.includes('worldbase: createRegistration("worldbase", worldbaseAgent)')) {
    const registrationPattern =
      /(\s*)opencode: createRegistration\("opencode", opencodeAgent\),/;
    if (!registrationPattern.test(text)) {
      throw new Error(
        "unexpected opencode-bench agents/index.ts layout: missing opencode registration",
      );
    }
    text = text.replace(
      registrationPattern,
      (match, indent) =>
        `${indent}worldbase: createRegistration("worldbase", worldbaseAgent),`,
    );
  }
  if (!text.includes("agents.opencode = createRegistration")) {
    const marker = "  };\n\n  function createRegistration";
    if (!text.includes(marker)) {
      throw new Error(
        "unexpected opencode-bench agents/index.ts layout: missing createRegistration",
      );
    }
    text = text.replace(
      marker,
      `  };\n\n  if (loadedOpencodeAgent) {\n    agents.opencode = createRegistration("opencode", loadedOpencodeAgent);\n  }\n\n  function createRegistration`,
    );
  }
  await writeFile(indexPath, text);
}

async function ensureBenchDir(benchDir) {
  if (!existsSync(benchDir)) {
    const source = findSourceClone();
    if (source) {
      console.log(`[worldbase-bench] copying ${source} -> ${benchDir}`);
      await copyLocalClone(source, benchDir);
    } else {
      console.log("[worldbase-bench] cloning anomalyco/opencode-bench...");
      await runCommand(
        "git",
        [
          "clone",
          "--depth",
          "1",
          "https://github.com/anomalyco/opencode-bench.git",
          benchDir,
        ],
        { cwd: REPO_ROOT },
      );
    }
  }
  const agentsDir = path.join(benchDir, "src", "agents");
  await mkdir(agentsDir, { recursive: true });
  const adapter = await readFile(ADAPTER_TEMPLATE, "utf8");
  const adapterPath = path.join(agentsDir, "worldbase.ts");
  if (!existsSync(adapterPath) || (await readFile(adapterPath, "utf8")) !== adapter) {
    await writeFile(adapterPath, adapter);
  }
  const indexPath = path.join(agentsDir, "index.ts");
  if (!existsSync(indexPath)) {
    throw new Error(`opencode-bench agents/index.ts not found at ${indexPath}`);
  }
  await patchIndex(indexPath);
  if (!existsSync(path.join(benchDir, "node_modules"))) {
    console.warn(
      "[worldbase-bench] node_modules is missing in the clone; run `bun install` there if needed",
    );
  }
}

async function listTasks(benchDir) {
  const tasksDir = path.join(benchDir, "src", "tasks");
  const entries = await readdir(tasksDir, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== SAMPLE_TASK &&
        existsSync(path.join(tasksDir, entry.name, "definition.yml")),
    )
    .map((entry) => entry.name)
    .sort();
}

async function resolveTasks(benchDir, requested) {
  const available = await listTasks(benchDir);
  const resolved = [];
  for (const entry of requested) {
    if (entry === "all") {
      resolved.push(...available);
    } else if (available.includes(entry)) {
      resolved.push(entry);
    } else {
      throw new Error(
        `unknown task: ${entry}; available tasks: ${available.join(", ")}`,
      );
    }
  }
  return [...new Set(resolved)];
}

async function runTask({ benchDir, binary, task, agentModel, resultsDir }) {
  const safeModel = agentModel.replace(/[^A-Za-z0-9._-]+/g, "_");
  const resultPath = path.join(resultsDir, `${safeModel}__${task}.json`);
  const cliModel =
    process.env.WORLDBASE_BENCH_MODEL?.trim() ||
    process.env.WORLDBASE_E2E_MODEL?.trim() ||
    DEFAULT_E2E_MODEL;
  const baseUrl =
    process.env.WORLDBASE_E2E_BASE_URL?.trim() || DEFAULT_BASE_URL;
  const env = {
    ...process.env,
    BENCH_AGENT: "worldbase",
    AGENT: "worldbase",
    MODEL: agentModel,
    TASK: task,
    RESULT_PATH: resultPath,
    WORLDBASE_BENCH_BIN: binary,
    WORLDBASE_BENCH_MODEL: cliModel,
    WORLDBASE_E2E_BASE_URL: baseUrl,
  };
  console.log(
    `[worldbase-bench] task=${task} model=${agentModel} cli-model=${cliModel}`,
  );
  await runCommand("bun", ["run", "github/run.ts"], { cwd: benchDir, env });
  if (!existsSync(resultPath)) {
    throw new Error(`opencode-bench did not write result JSON: ${resultPath}`);
  }
  console.log(`[worldbase-bench] wrote ${resultPath}`);
  return resultPath;
}

function average(values) {
  if (!values.length) return 0;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

async function summarizeResults(resultsDir) {
  if (!existsSync(resultsDir)) {
    throw new Error(`results directory not found: ${resultsDir}`);
  }
  const entries = await readdir(resultsDir, { withFileTypes: true });
  const files = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".json") &&
        entry.name !== "summary.json",
    )
    .map((entry) => path.join(resultsDir, entry.name))
    .sort();
  const results = [];
  for (const file of files) {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || !("task" in parsed)) continue;
    results.push({
      file: path.relative(REPO_ROOT, file),
      task: parsed.task,
      model: parsed.model,
      agent: parsed.agent,
      score: parsed.score?.final ?? null,
      usage: {
        input: Number(parsed.usage?.input ?? 0),
        output: Number(parsed.usage?.output ?? 0),
        cost: Number(parsed.usage?.cost ?? 0),
      },
      duration: parsed.duration ?? null,
    });
  }
  if (!results.length) {
    throw new Error(`no opencode-bench result JSON files found in ${resultsDir}`);
  }
  const groups = new Map();
  for (const result of results) {
    const key = `${result.agent}/${result.model}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  const summary = {
    generated_at: new Date().toISOString(),
    results,
    groups: [...groups.entries()].map(([key, rows]) => ({
      agent_model: key,
      tasks: rows.map((row) => row.task),
      average_score: average(rows.map((row) => Number(row.score ?? 0))),
      average_usage: {
        input: average(rows.map((row) => row.usage.input)),
        output: average(rows.map((row) => row.usage.output)),
        cost: average(rows.map((row) => row.usage.cost)),
      },
      average_duration_ms: average(rows.map((row) => Number(row.duration ?? 0))),
    })),
  };
  const summaryPath = path.join(resultsDir, "summary.json");
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`[worldbase-bench] wrote ${summaryPath}`);
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const benchDir = resolveFromRepo(
    process.env.WORLDBASE_BENCH_DIR,
    DEFAULT_BENCH_DIR,
  );
  const resultsDir = resolveFromRepo(
    process.env.WORLDBASE_BENCH_RESULTS_DIR,
    DEFAULT_RESULTS_DIR,
  );

  if (options.listTasks) {
    await ensureBenchDir(benchDir);
    console.log((await listTasks(benchDir)).join("\n"));
  }

  if (options.prepare) {
    const binary = await ensureBinary(options);
    await ensureBenchDir(benchDir);
    console.log(`[worldbase-bench] binary=${binary}`);
    console.log(`[worldbase-bench] clone=${benchDir}`);
  }

  if (options.tasks.length > 0) {
    const binary = await ensureBinary(options);
    await ensureBenchDir(benchDir);
    const tasks = await resolveTasks(benchDir, options.tasks);
    if (
      !process.env.WORLDBASE_E2E_API_KEY?.trim() &&
      !process.env.OPENCODE_API_KEY?.trim()
    ) {
      throw new Error(
        "WORLDBASE_E2E_API_KEY (or OPENCODE_API_KEY) is required to run tasks",
      );
    }
    if (!process.env.OPENCODE_API_KEY?.trim()) {
      console.warn(
        "[worldbase-bench] OPENCODE_API_KEY is not set; judge calls will fail",
      );
    }
    await mkdir(resultsDir, { recursive: true });
    for (const task of tasks) {
      await runTask({
        benchDir,
        binary,
        task,
        agentModel: options.model,
        resultsDir,
      });
    }
    await summarizeResults(resultsDir);
    return;
  }

  if (options.summarize) {
    await summarizeResults(resultsDir);
    return;
  }

  if (!options.prepare && !options.listTasks) {
    console.error(usage());
    process.exitCode = 1;
  }
}

await main().catch((error) => {
  console.error(
    `[worldbase-bench] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
