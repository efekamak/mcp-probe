import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as core from "@actions/core";
import type { AuditDiff } from "../src/diff.js";
import { formatMarkdownDiff, formatMarkdownSummary } from "../src/format.js";
import { probeMcpServer } from "../src/runner.js";
import { scrubText } from "../src/sanitize.js";
import { toSarifReport } from "../src/sarif.js";
import type { AuditReport, GeminiSchemaMode, ProbeTarget, TokenizerMode } from "../src/types.js";
import {
  collectSecretCandidates,
  createSecretRedactor,
  evaluateBaselineGate,
  parseBooleanInput,
  parseHttpHeadersInput,
  parseMaxTokenDeltaInput,
  parseStdioEnvInput,
  readBaselineReport,
  resolveBaselinePath,
  type BaselineGateResult,
} from "./lib.js";

function parseArgsInput(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
      throw new Error("args JSON must be an array of strings.");
    }
    return parsed;
  }
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    throw new Error("Unterminated quote in args input.");
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

async function resolveWorkingDir(workspaceDir: string, workingDirInput: string): Promise<string> {
  if (workspaceDir.includes("\0") || workingDirInput.includes("\0")) {
    throw new Error("working-directory must not contain null bytes.");
  }
  const trimmed = workingDirInput.trim();
  const cleaned =
    trimmed === "" || trimmed === "." || trimmed === "./" || trimmed === ".\\"
      ? "."
      : trimmed.replace(/^(?:\.\/|\.\\)+/, "").replace(/[\\/]+$/, "") || ".";
  if (path.isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error("working-directory must be a relative path inside GITHUB_WORKSPACE.");
  }
  const resolvedBase = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedBase, cleaned);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("working-directory escapes GITHUB_WORKSPACE.");
  }
  const [realBase, realTarget] = await Promise.all([
    fs.realpath(resolvedBase),
    fs.realpath(resolvedTarget),
  ]);
  const realRel = path.relative(realBase, realTarget);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error("working-directory symlink escapes GITHUB_WORKSPACE.");
  }
  const targetStat = await fs.stat(realTarget);
  if (!targetStat.isDirectory()) {
    throw new Error("working-directory must point to an existing directory.");
  }
  return realTarget;
}

async function writeArtifactFile(runnerTemp: string, ext: "json" | "sarif", text: string): Promise<string> {
  if (runnerTemp.includes("\0")) {
    throw new Error("RUNNER_TEMP must not contain null bytes.");
  }
  const realTemp = await fs.realpath(path.resolve(runnerTemp));
  const dir = path.join(realTemp, "mcp-probe");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Refusing to write into non-directory or symlinked RUNNER_TEMP/mcp-probe path.");
  }
  const realDir = await fs.realpath(dir);
  const relDir = path.relative(realTemp, realDir);
  if (relDir.startsWith("..") || path.isAbsolute(relDir) || relDir === "") {
    throw new Error("RUNNER_TEMP/mcp-probe escapes RUNNER_TEMP.");
  }
  const filePath = path.join(realDir, `${crypto.randomUUID()}.${ext}`);
  await fs.writeFile(filePath, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
  return filePath;
}

export async function run(): Promise<void> {
  // Mask every secret-looking input value before anything else can log or throw.
  const httpHeadersRaw = core.getInput("http-headers");
  const stdioEnvRaw = core.getInput("stdio-env");
  const secretCandidates = collectSecretCandidates(httpHeadersRaw, stdioEnvRaw);
  for (const secret of secretCandidates) {
    core.setSecret(secret);
  }
  const redactor = createSecretRedactor(secretCandidates);

  try {
    const command = core.getInput("command").trim();
    const argsRaw = core.getInput("args");
    const httpUrl = core.getInput("http-url").trim();
    const workingDirInput = core.getInput("working-directory");
    const timeoutRaw = core.getInput("timeout-ms").trim() || "15000";
    const failOn = (core.getInput("fail-on").trim() || "fail").toLowerCase();
    const tokenizerRaw = (core.getInput("tokenizer").trim() || "o200k_base").toLowerCase();
    const geminiModeRaw = (core.getInput("gemini-mode").trim() || "json-schema").toLowerCase();
    const baselineInput = core.getInput("baseline-path").trim();
    const maxTokenDelta = parseMaxTokenDeltaInput(core.getInput("max-token-delta"));
    const failOnBreaking = parseBooleanInput(core.getInput("fail-on-breaking"), "fail-on-breaking", true);

    if (!["fail", "warn", "none"].includes(failOn)) {
      throw new Error(`Invalid fail-on value "${failOn}" (expected fail, warn, or none).`);
    }

    let tokenizer: TokenizerMode;
    if (tokenizerRaw === "o200k" || tokenizerRaw === "o200k_base") {
      tokenizer = "o200k_base";
    } else if (tokenizerRaw === "bytes4") {
      tokenizer = "bytes4";
    } else {
      throw new Error(`Invalid tokenizer value "${tokenizerRaw}" (expected o200k_base or bytes4).`);
    }

    if (geminiModeRaw !== "json-schema" && geminiModeRaw !== "parameters") {
      throw new Error(`Invalid gemini-mode value "${geminiModeRaw}" (expected json-schema or parameters).`);
    }
    const geminiMode: GeminiSchemaMode = geminiModeRaw;

    const timeoutMs = /^\d+$/.test(timeoutRaw) ? Number.parseInt(timeoutRaw, 10) : Number.NaN;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 500 || timeoutMs > 120_000) {
      throw new Error("timeout-ms must be an integer between 500 and 120000.");
    }

    if ((command.length === 0 && httpUrl.length === 0) || (command.length > 0 && httpUrl.length > 0)) {
      throw new Error("Specify exactly one of 'command' (stdio) or 'http-url' (Streamable HTTP).");
    }

    const headers = parseHttpHeadersInput(httpHeadersRaw);
    const stdioEnv = parseStdioEnvInput(stdioEnvRaw);
    if (Object.keys(headers).length > 0 && httpUrl.length === 0) {
      throw new Error("http-headers requires http-url (Streamable HTTP transport).");
    }
    if (Object.keys(stdioEnv).length > 0 && command.length === 0) {
      throw new Error("stdio-env requires command (stdio transport).");
    }
    if (maxTokenDelta !== null && baselineInput.length === 0) {
      throw new Error("max-token-delta requires baseline-path.");
    }

    const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();
    const runnerTemp = process.env.RUNNER_TEMP || "";

    // Validate and load the baseline before spending time on the live audit.
    let baseline: AuditReport | null = null;
    if (baselineInput.length > 0) {
      const baselinePath = await resolveBaselinePath(baselineInput, { workspaceDir, runnerTemp });
      baseline = redactor.redactDeep(await readBaselineReport(baselinePath));
    }

    let target: ProbeTarget;
    if (httpUrl.length > 0) {
      target = {
        transport: "http",
        url: httpUrl,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else {
      const cwd = await resolveWorkingDir(workspaceDir, workingDirInput);
      target = {
        transport: "stdio",
        command,
        args: parseArgsInput(argsRaw),
        cwd,
        ...(Object.keys(stdioEnv).length > 0 ? { env: stdioEnv } : {}),
      };
    }

    const report = redactor.redactDeep(
      await probeMcpServer(target, {
        stepTimeoutMs: timeoutMs,
        failOnWarn: failOn === "warn",
        tokenizer,
        geminiMode,
      }),
    );

    let gate: BaselineGateResult | null = null;
    let diff: AuditDiff | null = null;
    if (baseline) {
      gate = evaluateBaselineGate(baseline, report, { maxTokenDelta, failOnBreaking });
      diff = redactor.redactDeep(gate.diff);
    }

    let resultPath = "";
    let sarifPath = "";
    if (runnerTemp.length > 0) {
      resultPath = await writeArtifactFile(runnerTemp, "json", `${JSON.stringify(report, null, 2)}\n`);
      sarifPath = await writeArtifactFile(
        runnerTemp,
        "sarif",
        `${JSON.stringify(redactor.redactDeep(toSarifReport(report)), null, 2)}\n`,
      );
    }

    core.setOutput("status", report.status);
    core.setOutput("score", String(report.score));
    core.setOutput("grade", report.grade);
    core.setOutput("tool-count", String(report.context.toolCount));
    core.setOutput("estimated-tokens", String(report.context.estimatedTokens));
    core.setOutput("failed-checks", String(report.counts.fail));
    core.setOutput("result-path", resultPath);
    core.setOutput("sarif-path", sarifPath);
    core.setOutput("token-delta", gate && gate.tokenDelta !== null ? String(gate.tokenDelta) : "");
    core.setOutput("breaking-changes", String(gate ? gate.breakingChanges : 0));
    core.setOutput("regressed-checks", String(gate ? gate.regressedChecks : 0));

    if (gate && gate.tokenDelta === null) {
      core.warning("Baseline and current reports use different tokenizers; token-delta is not comparable.");
    }

    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        const markdown = diff
          ? `${formatMarkdownSummary(report)}\n${formatMarkdownDiff(diff)}`
          : formatMarkdownSummary(report);
        await core.summary.addRaw(redactor.redactText(markdown)).write();
      } catch {
        core.warning("Could not write GitHub Step Summary.");
      }
    }

    const problems: string[] = [];
    if (report.status === "error") {
      problems.push(`mcp-probe error: ${report.fatalError ?? "could not audit MCP server"}`);
    } else if (failOn === "fail" && report.status === "failed") {
      problems.push(
        `mcp-probe failed (Grade ${report.grade}, ${report.score}/100, ${report.counts.fail} failed check(s)).`,
      );
    } else if (failOn === "warn" && (report.status === "failed" || report.status === "warned")) {
      problems.push(
        `mcp-probe did not pass cleanly under fail-on=warn (Grade ${report.grade}, ${report.score}/100).`,
      );
    }
    if (gate && gate.failures.length > 0) {
      problems.push(`mcp-probe baseline regression: ${gate.failures.join("; ")}.`);
    }

    if (problems.length > 0) {
      core.setFailed(redactor.redactText(problems.join(" ")));
    } else {
      const deltaNote = gate
        ? ` | baseline diff: ${gate.tokenDelta === null ? "n/a" : gate.tokenDelta} tokens, ${gate.breakingChanges} breaking, ${gate.regressedChecks} regressed`
        : "";
      core.info(
        redactor.redactText(
          `mcp-probe ${report.status}: Grade ${report.grade} (${report.score}/100), ${report.context.toolCount} tools${deltaNote}`,
        ),
      );
    }
  } catch (err) {
    const msg = redactor.redactText(scrubText(err instanceof Error ? err.message : String(err), 300));
    core.setOutput("status", "error");
    core.setOutput("score", "0");
    core.setOutput("grade", "F");
    core.setOutput("tool-count", "0");
    core.setOutput("estimated-tokens", "0");
    core.setOutput("failed-checks", "0");
    core.setOutput("result-path", "");
    core.setOutput("sarif-path", "");
    core.setOutput("token-delta", "");
    core.setOutput("breaking-changes", "0");
    core.setOutput("regressed-checks", "0");
    core.setFailed(`mcp-probe error: ${msg}`);
  }
}

void run();
