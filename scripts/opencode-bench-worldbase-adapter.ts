import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { Agent } from "./index.js";

const DEFAULT_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
const DEFAULT_ALLOWED_TOOLS =
  "read_workspace_file,write_workspace_file,edit_workspace_file,patch_workspace_file,list_workspace_files,glob_workspace,grep_workspace,run_shell_command,get_command_status,manage_todo_list";
const MAX_STDERR_CHARS = 8192;

export const models: string[] = [
  "deepseek-v4.1-flash",
  "opencode/deepseek-v4.1-flash",
  "opencode-go/deepseek-v4.1-flash",
];

function moduleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function resolveBin(): string {
  const configured = process.env.WORLDBASE_BENCH_BIN?.trim();
  if (configured) return path.resolve(process.cwd(), configured);
  const fromCwd = path.resolve(
    process.cwd(),
    "harness-rs/target/debug/worldbase",
  );
  if (existsSync(fromCwd)) return fromCwd;
  const fromRepo = path.resolve(
    moduleDir(),
    "../../../../harness-rs/target/debug/worldbase",
  );
  if (existsSync(fromRepo)) return fromRepo;
  return fromCwd;
}

function resolveModel(model: string): string {
  const override = process.env.WORLDBASE_BENCH_MODEL?.trim();
  if (override) return override;
  return model.replace(/^(?:opencode-go|opencode)\//, "");
}

function resolveBaseUrl(): string {
  return (
    process.env.WORLDBASE_E2E_BASE_URL?.trim() || DEFAULT_BASE_URL
  );
}

interface Redactor {
  apply(text: string): string;
}

function createRedactor(): Redactor {
  const values = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) values.add(trimmed);
  };
  add(process.env.WORLDBASE_E2E_API_KEY);
  add(process.env.OPENCODE_API_KEY);
  add(process.env.OPENAI_API_KEY);
  add(process.env.ANTHROPIC_API_KEY);
  for (const [name, value] of Object.entries(process.env)) {
    if (
      value &&
      value.length >= 8 &&
      /(KEY|TOKEN|SECRET|PASSWORD)/i.test(name)
    ) {
      add(value);
    }
  }
  const secrets = [...values].sort((a, b) => b.length - a.length);
  return {
    apply(text: string): string {
      let redacted = text;
      for (const secret of secrets) {
        redacted = redacted.split(secret).join("[REDACTED]");
      }
      return redacted;
    },
  };
}

function summarizeStderr(stderr: string): string {
  const trimmed = stderr.trim();
  if (trimmed.length <= 2000) return trimmed;
  return trimmed.slice(trimmed.length - 2000);
}

function parseJson(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function numeric(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

const worldbaseAgent: Agent.Definition = {
  async run(model, prompt, options) {
    const redactor = createRedactor();
    const bin = resolveBin();
    const modelId = resolveModel(model);
    const baseUrl = resolveBaseUrl();
    const allowedTools =
      process.env.WORLDBASE_BENCH_ALLOWED_TOOLS?.trim() ||
      DEFAULT_ALLOWED_TOOLS;

    if (
      !process.env.WORLDBASE_E2E_API_KEY?.trim() &&
      !process.env.OPENCODE_API_KEY?.trim()
    ) {
      throw new Error(
        "WORLDBASE_E2E_API_KEY or OPENCODE_API_KEY is required for the worldbase agent",
      );
    }

    const args = [
      "coding",
      "--workspace",
      options.cwd,
      "--json",
      "--auto-approve",
      "--model",
      modelId,
      "--protocol",
      "openai-chat",
      "--base-url",
      baseUrl,
      "--api-key-env",
      "WORLDBASE_E2E_API_KEY",
      "--allowed-tools",
      allowedTools,
      "--timeout-secs",
      process.env.WORLDBASE_BENCH_TIMEOUT_SECS?.trim() || "1080",
    ];

    options.logger.log(
      `worldbase coding --model ${modelId} --workspace ${options.cwd}`,
    );

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: process.cwd(),
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdout: string[] = [];
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => stdout.push(chunk));
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        if (stderr.length > MAX_STDERR_CHARS) {
          stderr = stderr.slice(stderr.length - MAX_STDERR_CHARS);
        }
      });
      child.stdin.on("error", () => {});
      child.on("error", (error) => {
        reject(
          new Error(
            `failed to start worldbase (${redactor.apply(error.message)})`,
          ),
        );
      });
      child.on("close", (code, signal) => {
        resolve({
          code,
          signal,
          stdout: stdout.join(""),
          stderr,
        });
      });
      child.stdin.end(prompt);
    });

    const stdout = result.stdout.trim();
    const stderrSummary = redactor.apply(summarizeStderr(result.stderr));
    let parsed: Record<string, unknown> | undefined;
    if (stdout) {
      try {
        parsed = parseJson(JSON.parse(stdout));
      } catch {
        parsed = undefined;
      }
    }

    if (result.code !== 0) {
      const failure = parsed?.error ? String(parsed.error) : "";
      const status =
        result.code !== null
          ? `exit code ${result.code}`
          : `signal ${result.signal ?? "unknown"}`;
      const details = [
        failure ? `error: ${redactor.apply(failure)}` : "",
        stderrSummary ? `stderr: ${stderrSummary}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
      const fallback =
        !details && stdout
          ? `stdout: ${redactor.apply(stdout.slice(0, 500))}`
          : "";
      throw new Error(
        `worldbase failed with ${status}${details || fallback ? ` (${details || fallback})` : ""}`,
      );
    }

    if (!parsed) {
      const snippet = redactor.apply(stdout.slice(0, 500));
      throw new Error(
        `worldbase returned invalid JSON${stderrSummary ? `; stderr: ${stderrSummary}` : ""}${snippet ? `; stdout: ${snippet}` : ""}`,
      );
    }

    if (parsed.done === false) {
      const reason = parsed.stop_reason ? String(parsed.stop_reason) : "error";
      const message = parsed.error ? String(parsed.error) : "";
      throw new Error(
        `worldbase run failed (${redactor.apply(reason)})${message ? `: ${redactor.apply(message)}` : ""}`,
      );
    }

    const actions = Array.isArray(parsed.actions)
      ? parsed.actions.map((action) =>
          redactor.apply(
            typeof action === "string" ? action : JSON.stringify(action),
          ),
        )
      : [];
    const usage =
      parsed.usage && typeof parsed.usage === "object"
        ? (parsed.usage as Record<string, unknown>)
        : {};
    const normalizedUsage = {
      input: numeric(usage.input),
      output: numeric(usage.output),
      cost: numeric(usage.cost),
    };
    options.logger.debug(`Usage: ${JSON.stringify(normalizedUsage)}`);
    return { actions, usage: normalizedUsage };
  },
  cleanup() {},
};

export default worldbaseAgent;
