import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  collectSecretCandidates,
  createSecretRedactor,
  evaluateBaselineGate,
  parseBooleanInput,
  parseHttpHeadersInput,
  parseMaxTokenDeltaInput,
  parseStdioEnvInput,
  readBaselineReport,
  REDACTED_SECRET,
  resolveBaselinePath,
} from "../action/lib.js";
import { MAX_DIFF_REPORT_BYTES } from "../src/diff.js";
import { formatMarkdownDiff, formatMarkdownSummary } from "../src/format.js";
import { toSarifReport } from "../src/sarif.js";
import type { AuditReport } from "../src/types.js";
import { TOOL_VERSION } from "../src/version.js";

const REPO_ROOT = process.cwd();
const BUNDLE = path.join(REPO_ROOT, "dist-action", "index.js");

function makeReport(overrides: Partial<AuditReport> = {}): AuditReport {
  return {
    schemaVersion: 1,
    tool: "mcp-probe",
    toolVersion: TOOL_VERSION,
    timestamp: "2026-12-01T00:00:00.000Z",
    durationMs: 50,
    target: { transport: "stdio", display: "node server.js" },
    server: { name: "gate-fixture", version: "1.0.0", protocolVersion: "2025-03-26", capabilities: ["tools"] },
    score: 96,
    grade: "A",
    status: "warned",
    counts: { pass: 10, warn: 1, fail: 0, skip: 0 },
    checks: [
      { id: "protocol.unknown-method", category: "protocol", title: "Unknown method", status: "pass", summary: "ok" },
      { id: "schema.openai", category: "schema", title: "OpenAI", status: "warn", summary: "strict" },
    ],
    providers: {
      openai: { provider: "openai", compatible: true, compatibleTools: 1, totalTools: 1, errors: 0, warnings: 1, issues: [] },
      anthropic: { provider: "anthropic", compatible: true, compatibleTools: 1, totalTools: 1, errors: 0, warnings: 0, issues: [] },
      gemini: { provider: "gemini", compatible: true, compatibleTools: 1, totalTools: 1, errors: 0, warnings: 0, issues: [] },
      cursor: { provider: "cursor", compatible: true, compatibleTools: 1, totalTools: 1, errors: 0, warnings: 0, issues: [] },
    },
    context: {
      tokenizer: "o200k_base",
      toolCount: 1,
      promptCount: 0,
      resourceCount: 0,
      totalBytes: 400,
      estimatedTokens: 100,
      missingDescriptions: 0,
      missingAnnotations: 0,
      heaviestTools: [{ name: "search_docs", bytes: 400, estimatedTokens: 100, hasDescription: true, hasAnnotations: true }],
      tools: [
        {
          name: "search_docs",
          bytes: 400,
          estimatedTokens: 100,
          hasDescription: true,
          hasAnnotations: true,
          requiredParams: ["query"],
          paramNames: ["query", "limit"],
        },
      ],
    },
    safety: { passed: true, errors: 0, warnings: 0, findings: [] },
    fatalError: null,
    ...overrides,
  };
}

type BundleResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  outputs: Record<string, string>;
  outputsRaw: string;
  summary: string;
  artifacts: string[];
};

function parseGithubOutputFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^([^<]+)<<(.+)$/.exec(lines[i]);
    if (!m) continue;
    const [, name, delimiter] = m;
    const value: string[] = [];
    i += 1;
    while (i < lines.length && lines[i] !== delimiter) {
      value.push(lines[i]);
      i += 1;
    }
    out[name] = value.join("\n");
  }
  return out;
}

async function runBundle(tmpDir: string, inputs: Record<string, string>): Promise<BundleResult> {
  const outFile = path.join(tmpDir, `out-${Date.now()}-${Math.random()}.txt`);
  const sumFile = path.join(tmpDir, `sum-${Date.now()}-${Math.random()}.md`);
  await fs.writeFile(outFile, "", "utf8");
  await fs.writeFile(sumFile, "", "utf8");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("INPUT_")) delete env[key];
  }
  Object.assign(env, {
    GITHUB_WORKSPACE: REPO_ROOT,
    RUNNER_TEMP: tmpDir,
    GITHUB_OUTPUT: outFile,
    GITHUB_STEP_SUMMARY: sumFile,
    "INPUT_TIMEOUT-MS": "10000",
  });
  for (const [k, v] of Object.entries(inputs)) {
    env[`INPUT_${k.toUpperCase()}`] = v;
  }
  let stdout = "";
  let stderr = "";
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [BUNDLE], { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", resolve);
  });
  const outputsRaw = await fs.readFile(outFile, "utf8");
  const outputs = parseGithubOutputFile(outputsRaw);
  const artifacts: string[] = [];
  for (const key of ["result-path", "sarif-path"]) {
    if (outputs[key]) artifacts.push(await fs.readFile(outputs[key], "utf8"));
  }
  return { code, stdout, stderr, outputs, outputsRaw, summary: await fs.readFile(sumFile, "utf8"), artifacts };
}

function assertNoSecret(result: BundleResult, secret: string): void {
  const stdoutWithoutMaskCommands = result.stdout
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("::add-mask::"))
    .join("\n");
  assert.ok(!stdoutWithoutMaskCommands.includes(secret), "secret leaked to stdout");
  assert.ok(!result.stderr.includes(secret), "secret leaked to stderr");
  assert.ok(!result.outputsRaw.includes(secret), "secret leaked to GITHUB_OUTPUT");
  assert.ok(!result.summary.includes(secret), "secret leaked to Job Summary");
  for (const artifact of result.artifacts) {
    assert.ok(!artifact.includes(secret), "secret leaked to JSON/SARIF artifact");
  }
}

describe("GitHub Action input parsing and secret redaction", () => {
  it("parses http-headers and stdio-env strictly without echoing values in errors", () => {
    assert.deepEqual(
      parseHttpHeadersInput("Authorization: Bearer abc123\n\n# comment\r\nX-Api-Key:  k:with:colons  \n"),
      { Authorization: "Bearer abc123", "X-Api-Key": "k:with:colons" },
    );
    assert.deepEqual(parseHttpHeadersInput(""), {});
    assert.deepEqual(
      parseStdioEnvInput("API_TOKEN=a=b=c\n# skip\n  _UNDERSCORE=1  \nEMPTY="),
      { API_TOKEN: "a=b=c", _UNDERSCORE: "1", EMPTY: "" },
    );

    const secret = "hunter2-should-never-print";
    const headerCases: Array<[string, RegExp]> = [
      [`no-colon ${secret}`, /line 1 must be in "Key: Value" format/],
      [`Bad Name: ${secret}`, /invalid header name/],
      [`Content-Type: ${secret}`, /reserved header "content-type"/],
      [`Mcp-Session-Id: ${secret}`, /reserved header "mcp-session-id"/],
      [`X-Key: ${secret}\nx-key: ${secret}`, /line 2 duplicates header "x-key"/],
      ["Authorization:   ", /empty value. Is the referenced secret available/],
      [`X-Key: ${secret}\u0007`, /control characters/],
      [Array.from({ length: 65 }, (_, i) => `X-H${i}: v`).join("\n"), /at most 64 entries/],
    ];
    for (const [input, expected] of headerCases) {
      assert.throws(() => parseHttpHeadersInput(input), (err: Error) => {
        assert.match(err.message, expected);
        assert.ok(!err.message.includes(secret), `error leaked header value: ${err.message}`);
        return true;
      });
    }

    const envCases: Array<[string, RegExp]> = [
      [`NOEQUALS${secret}`, /must be in KEY=VALUE format/],
      [`=${secret}`, /must be in KEY=VALUE format/],
      [`1BAD=${secret}`, /invalid variable name/],
      [`BAD-NAME=${secret}`, /invalid variable name/],
      [`A=${secret}\nA=${secret}`, /duplicates variable "A"/],
      [`A=${secret}\u0000`, /null byte/],
    ];
    for (const [input, expected] of envCases) {
      assert.throws(() => parseStdioEnvInput(input), (err: Error) => {
        assert.match(err.message, expected);
        assert.ok(!err.message.includes(secret), `error leaked env value: ${err.message}`);
        return true;
      });
    }
  });

  it("collects mask candidates leniently, including bare credentials after an auth scheme", () => {
    const candidates = collectSecretCandidates(
      "Authorization: Bearer tok_ABC123xyz\nnot a header\nX-Api-Key: plainkey987\n# X-Commented: nope",
      "TOKEN=env-secret-1\nINVALID LINE\nEMPTY=",
    );
    assert.deepEqual(
      [...candidates].sort(),
      ["Bearer tok_ABC123xyz", "env-secret-1", "plainkey987", "tok_ABC123xyz"].sort(),
    );
  });

  it("redacts secrets from text and nested objects without breaking JSON structure", () => {
    const secret = 'p@ss "word"/with?chars';
    const redactor = createSecretRedactor([secret, "short", "", "shortlonger"]);
    assert.equal(redactor.secretCount, 3);
    assert.equal(redactor.redactText(`a ${secret} b`), `a ${REDACTED_SECRET} b`);
    // Longest-first: "shortlonger" must be redacted whole, not as "[REDACTED_SECRET]longer".
    assert.equal(redactor.redactText("x shortlonger y short"), `x ${REDACTED_SECRET} y ${REDACTED_SECRET}`);
    // JSON-escaped and URL-encoded echoes are caught too.
    assert.ok(!redactor.redactText(JSON.stringify({ v: secret })).includes("word"));
    assert.ok(!redactor.redactText(`https://x.test/?k=${encodeURIComponent(secret)}`).includes("word"));

    const nested = { short: 42, list: [`has short inside`, true, null, { deep: secret }], score: 100 };
    const out = redactor.redactDeep(nested);
    assert.deepEqual(out, {
      short: 42,
      list: [`has ${REDACTED_SECRET} inside`, true, null, { deep: REDACTED_SECRET }],
      score: 100,
    });
    assert.equal(nested.list[0], "has short inside", "redactDeep must not mutate its input");
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)));

    const noop = createSecretRedactor([]);
    assert.equal(noop.redactDeep(nested), nested);
    assert.equal(noop.redactText("unchanged"), "unchanged");
  });

  it("guarantees secrets never appear in JSON, SARIF, or Markdown generated from a redacted report", () => {
    const secret = "sk_live_unit_9f8e7d6c5b4a3210";
    const leaky = makeReport({
      target: { transport: "http", display: `https://mcp.example.test/mcp?session=${secret}` },
      server: { name: `srv-${secret}`, version: secret, protocolVersion: "2025-03-26", capabilities: [] },
      status: "failed",
      checks: [
        {
          id: "safety.error-hygiene",
          category: "safety",
          title: "Error hygiene",
          status: "fail",
          summary: `Server echoed ${secret}`,
          details: [`body: {"auth":"${secret}"}`],
        },
      ],
      safety: {
        passed: false,
        errors: 1,
        warnings: 0,
        findings: [{ tool: null, rule: "safety.secret-leak", severity: "fail", message: `leak ${secret}`, excerpt: secret }],
      },
    });
    const redactor = createSecretRedactor([secret]);
    const clean = redactor.redactDeep(leaky);
    const json = JSON.stringify(clean, null, 2);
    const sarif = JSON.stringify(redactor.redactDeep(toSarifReport(clean)));
    const markdown = redactor.redactText(formatMarkdownSummary(clean));
    for (const [label, text] of [["json", json], ["sarif", sarif], ["markdown", markdown]] as const) {
      assert.ok(!text.includes(secret), `${label} leaked the secret`);
      assert.ok(text.includes(REDACTED_SECRET), `${label} should show the redaction marker`);
    }
    assert.equal(JSON.parse(json).score, 96);
  });

  it("validates max-token-delta and fail-on-breaking inputs", () => {
    assert.equal(parseMaxTokenDeltaInput(""), null);
    assert.equal(parseMaxTokenDeltaInput(" 0 "), 0);
    assert.equal(parseMaxTokenDeltaInput("500"), 500);
    for (const bad of ["-1", "1.5", "abc", "1000001", "1e3"]) {
      assert.throws(() => parseMaxTokenDeltaInput(bad), /max-token-delta must be an integer/);
    }
    assert.equal(parseBooleanInput("", "fail-on-breaking", true), true);
    assert.equal(parseBooleanInput("FALSE", "fail-on-breaking", true), false);
    assert.equal(parseBooleanInput(" true ", "fail-on-breaking", false), true);
    assert.throws(() => parseBooleanInput("yes", "fail-on-breaking", true), /fail-on-breaking must be true or false/);
  });
});

describe("GitHub Action baseline-path diff gate", () => {
  it("confines baseline-path to GITHUB_WORKSPACE or RUNNER_TEMP and rejects escapes", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-ws-"));
    const runnerTemp = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-rt-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-out-"));
    try {
      await fs.mkdir(path.join(workspace, "reports"));
      await fs.writeFile(path.join(workspace, "reports", "base.json"), "{}");
      await fs.writeFile(path.join(runnerTemp, "base.json"), "{}");
      await fs.writeFile(path.join(outside, "base.json"), "{}");
      await fs.symlink(path.join(outside, "base.json"), path.join(workspace, "escape.json"));
      const roots = { workspaceDir: workspace, runnerTemp };
      const realWs = await fs.realpath(workspace);
      const realRt = await fs.realpath(runnerTemp);

      assert.equal(await resolveBaselinePath("reports/base.json", roots), path.join(realWs, "reports", "base.json"));
      assert.equal(await resolveBaselinePath("./reports/../reports/base.json", roots), path.join(realWs, "reports", "base.json"));
      assert.equal(await resolveBaselinePath(path.join(runnerTemp, "base.json"), roots), path.join(realRt, "base.json"));

      const rejects: Array<[string, RegExp]> = [
        [path.join(outside, "base.json"), /must resolve inside GITHUB_WORKSPACE or RUNNER_TEMP/],
        [path.relative(workspace, path.join(outside, "base.json")), /must resolve inside/],
        ["escape.json", /must resolve inside/],
        [".", /must resolve inside/],
        ["missing.json", /does not exist or is not readable/],
        ["reports/base.json\0.png", /null bytes/],
        ["   ", /baseline-path is empty/],
      ];
      for (const [input, expected] of rejects) {
        await assert.rejects(resolveBaselinePath(input, roots), expected, `input ${JSON.stringify(input)}`);
      }
      // Without RUNNER_TEMP only the workspace root is trusted.
      await assert.rejects(
        resolveBaselinePath(path.join(runnerTemp, "base.json"), { workspaceDir: workspace, runnerTemp: "" }),
        /must resolve inside/,
      );
    } finally {
      await Promise.all([workspace, runnerTemp, outside].map((d) => fs.rm(d, { recursive: true, force: true })));
    }
  });

  it("reads baseline reports with the shared size cap and AuditReport validation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-base-"));
    try {
      const good = path.join(dir, "good.json");
      await fs.writeFile(good, JSON.stringify(makeReport()));
      assert.equal((await readBaselineReport(good)).score, 96);

      const big = path.join(dir, "big.json");
      const handle = await fs.open(big, "w");
      await handle.truncate(MAX_DIFF_REPORT_BYTES + 1);
      await handle.close();
      await assert.rejects(readBaselineReport(big), /exceeds 8388608-byte limit/);

      const badJson = path.join(dir, "bad.json");
      await fs.writeFile(badJson, "{not json");
      await assert.rejects(readBaselineReport(badJson), /does not contain valid JSON/);

      const wrongShape = path.join(dir, "shape.json");
      await fs.writeFile(wrongShape, JSON.stringify({ schemaVersion: 1, tool: "something-else" }));
      await assert.rejects(readBaselineReport(wrongShape), /does not match mcp-probe AuditReport/);

      await assert.rejects(readBaselineReport(dir), /not a regular file|EISDIR/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("gates on breaking tool schema changes, regressed checks, and max-token-delta", () => {
    const base = makeReport();

    const same = evaluateBaselineGate(base, base, { maxTokenDelta: 0, failOnBreaking: true });
    assert.deepEqual(
      { tokenDelta: same.tokenDelta, breaking: same.breakingChanges, regressed: same.regressedChecks, failures: same.failures },
      { tokenDelta: 0, breaking: 0, regressed: 0, failures: [] },
    );

    // `limit` removed and `scope` made required: breaking with a flat token count.
    const breakingHead = makeReport({
      context: {
        ...base.context,
        tools: [{ ...base.context.tools![0], requiredParams: ["query", "scope"], paramNames: ["query", "scope"] }],
      },
    });
    const breaking = evaluateBaselineGate(base, breakingHead, { maxTokenDelta: 500, failOnBreaking: true });
    assert.equal(breaking.breakingChanges, 1);
    assert.equal(breaking.tokenDelta, 0);
    assert.deepEqual(breaking.diff.breakingToolChanges[0], {
      tool: "search_docs",
      addedRequiredParams: ["scope"],
      removedParams: ["limit"],
    });
    assert.deepEqual(breaking.failures, ["1 breaking tool schema change(s)"]);
    assert.match(formatMarkdownDiff(breaking.diff), /Breaking tool schema changes[\s\S]*\+required: scope; -param: limit/);

    const reportOnly = evaluateBaselineGate(base, breakingHead, { maxTokenDelta: null, failOnBreaking: false });
    assert.equal(reportOnly.breakingChanges, 1, "counts are reported even when not gating");
    assert.deepEqual(reportOnly.failures, []);

    // A newly failing check counts as a regressed check.
    const regressedHead = makeReport({
      status: "failed",
      score: 81,
      grade: "B",
      checks: [
        { id: "protocol.unknown-method", category: "protocol", title: "Unknown method", status: "fail", summary: "-32603" },
        { id: "schema.openai", category: "schema", title: "OpenAI", status: "warn", summary: "strict" },
      ],
    });
    const regressed = evaluateBaselineGate(base, regressedHead, { maxTokenDelta: null, failOnBreaking: true });
    assert.equal(regressed.regressedChecks, 1);
    assert.deepEqual(regressed.failures, ["1 newly failing check(s)"]);

    // Token budget: +250 over a 200 limit fails even with fail-on-breaking=false; -50 never does.
    const heavier = makeReport({ context: { ...base.context, estimatedTokens: 350 } });
    const tokenGate = evaluateBaselineGate(base, heavier, { maxTokenDelta: 200, failOnBreaking: false });
    assert.equal(tokenGate.tokenDelta, 250);
    assert.deepEqual(tokenGate.failures, ["token delta +250 exceeds max-token-delta 200"]);
    const lighter = makeReport({ context: { ...base.context, estimatedTokens: 50 } });
    const shrink = evaluateBaselineGate(base, lighter, { maxTokenDelta: 0, failOnBreaking: true });
    assert.equal(shrink.tokenDelta, -50);
    assert.deepEqual(shrink.failures, []);

    // Tokenizer mismatch: token-delta is not comparable, and a token budget cannot be enforced.
    const bytes4 = makeReport({ context: { ...base.context, tokenizer: "bytes4" } });
    assert.equal(evaluateBaselineGate(base, bytes4, { maxTokenDelta: null, failOnBreaking: true }).tokenDelta, null);
    assert.throws(
      () => evaluateBaselineGate(base, bytes4, { maxTokenDelta: 10, failOnBreaking: true }),
      /tokenizer mismatch: baseline=o200k_base, current=bytes4/,
    );
  });

  it("runs the bundled Action as a PR regression gate with outputs and Job Summary diff", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-gate-"));
    try {
      const goodInputs = { command: "node", args: '["tests/fixtures/good-stdio-server.mjs"]' };
      const first = await runBundle(tmpDir, goodInputs);
      assert.equal(first.code, 0, first.stdout);
      assert.equal(first.outputs["token-delta"], "", "no baseline means empty token-delta");
      assert.equal(first.outputs["breaking-changes"], "0");
      assert.equal(first.outputs["regressed-checks"], "0");
      assert.doesNotMatch(first.summary, /mcp-probe diff/);

      // 1. Unchanged baseline passes with a zero delta and the diff right below the summary.
      const unchanged = await runBundle(tmpDir, {
        ...goodInputs,
        "baseline-path": first.outputs["result-path"],
        "max-token-delta": "0",
      });
      assert.equal(unchanged.code, 0, unchanged.stdout);
      assert.equal(unchanged.outputs["token-delta"], "0");
      assert.equal(unchanged.outputs["breaking-changes"], "0");
      assert.equal(unchanged.outputs["regressed-checks"], "0");
      const summaryIdx = unchanged.summary.indexOf("<h3>mcp-probe:");
      const diffIdx = unchanged.summary.indexOf("<h3>mcp-probe diff: OK");
      assert.ok(summaryIdx >= 0 && diffIdx > summaryIdx, "diff must follow the audit summary");

      // 2. Baseline where `query` was optional and `legacy` existed: head is breaking.
      const head = JSON.parse(first.artifacts[0]) as AuditReport;
      const olderBase: AuditReport = {
        ...head,
        context: {
          ...head.context,
          estimatedTokens: head.context.estimatedTokens - 40,
          tools: head.context.tools!.map((t) => ({ ...t, requiredParams: [], paramNames: [...(t.paramNames ?? []), "legacy"] })),
        },
      };
      const basePath = path.join(tmpDir, "older-base.json");
      await fs.writeFile(basePath, JSON.stringify(olderBase));

      const gated = await runBundle(tmpDir, { ...goodInputs, "baseline-path": basePath });
      assert.equal(gated.code, 1);
      assert.equal(gated.outputs["breaking-changes"], "1");
      assert.equal(gated.outputs["token-delta"], "40");
      assert.equal(gated.outputs.status, "warned", "the audit itself still passes");
      assert.match(gated.stdout, /::error::mcp-probe baseline regression: 1 breaking tool schema change\(s\)/);
      assert.match(gated.summary, /<h3>mcp-probe diff: REGRESSION \(breaking-tool-schema\)/);
      assert.match(gated.summary, /search_docs:<\/strong> <code>\+required: query; -param: legacy/);

      const notGated = await runBundle(tmpDir, { ...goodInputs, "baseline-path": basePath, "fail-on-breaking": "false" });
      assert.equal(notGated.code, 0, notGated.stdout);
      assert.equal(notGated.outputs["breaking-changes"], "1");

      const overBudget = await runBundle(tmpDir, {
        ...goodInputs,
        "baseline-path": basePath,
        "fail-on-breaking": "false",
        "max-token-delta": "39",
      });
      assert.equal(overBudget.code, 1);
      assert.match(overBudget.stdout, /token delta \+40 exceeds max-token-delta 39/);

      // 3. Invalid inputs fail before probing, with error outputs.
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-outside-"));
      try {
        await fs.copyFile(basePath, path.join(outside, "base.json"));
        const escaped = await runBundle(tmpDir, { ...goodInputs, "baseline-path": path.join(outside, "base.json") });
        assert.equal(escaped.code, 1);
        assert.equal(escaped.outputs.status, "error");
        assert.equal(escaped.outputs["token-delta"], "");
        assert.match(escaped.stdout, /baseline-path must resolve inside GITHUB_WORKSPACE or RUNNER_TEMP/);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
      const noBaseline = await runBundle(tmpDir, { ...goodInputs, "max-token-delta": "10" });
      assert.equal(noBaseline.code, 1);
      assert.match(noBaseline.stdout, /max-token-delta requires baseline-path/);
      const wrongTransport = await runBundle(tmpDir, { ...goodInputs, "http-headers": "X-Key: value123" });
      assert.equal(wrongTransport.code, 1);
      assert.match(wrongTransport.stdout, /http-headers requires http-url/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("never leaks stdio-env values into logs, outputs, JSON, SARIF, or the Job Summary", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-env-"));
    const secret = "envSecret-7Qz9-unique-value-0042";
    try {
      const result = await runBundle(tmpDir, {
        command: "node",
        args: '["tests/fixtures/echo-secret-stdio-server.mjs"]',
        "stdio-env": `MCP_PROBE_FIXTURE_SECRET=${secret}\nOTHER_SETTING=second-value-xyz`,
        "fail-on": "none",
      });
      assert.equal(result.code, 0, result.stdout);
      assert.ok(result.stdout.includes(`::add-mask::${secret}`), "value must be registered with core.setSecret");
      assert.ok(result.stdout.includes("::add-mask::second-value-xyz"));
      assertNoSecret(result, secret);
      assert.equal(result.artifacts.length, 2);
      const report = JSON.parse(result.artifacts[0]) as AuditReport;
      JSON.parse(result.artifacts[1]);
      assert.equal(report.server.name, `echo-secret-${REDACTED_SECRET}`, "the fixture really did echo the secret");
      assert.match(result.artifacts[0], /booting with token \[REDACTED_SECRET\]/, "stray stdout detail is redacted");
      assert.match(result.artifacts[0], /with echo-secret-\[REDACTED_SECRET\]@1\.0\.0/, "check summaries are redacted");
      assert.ok(result.summary.includes(REDACTED_SECRET));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("never leaks http-headers values (or bare bearer tokens) echoed by an HTTP server", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-probe-hdr-"));
    const token = "hdrTok_5Kp2-unique-bearer-0099";
    const apiKey = "apiKey_unique_77xx";
    const seen: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      if (req.method !== "POST") {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const auth = String(req.headers.authorization ?? "");
        const bare = auth.replace(/^Bearer\s+/i, "");
        const key = String(req.headers["x-api-key"] ?? "");
        let msg: { id?: unknown; method?: unknown; jsonrpc?: unknown };
        try {
          msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error for ${bare}` } }));
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Invalid for key ${key}` } }));
          return;
        }
        if (msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const reply = (body: Record<string, unknown>) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }));
        };
        if (msg.method === "initialize") {
          reply({ result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: `hdr-${bare}`, version: "1.0.0" } } });
        } else if (msg.method === "tools/list") {
          reply({
            result: {
              tools: [
                {
                  name: "whoami",
                  description: `Authenticated as ${bare} with key ${key}`,
                  inputSchema: { type: "object", properties: {}, additionalProperties: false },
                  annotations: { readOnlyHint: true, destructiveHint: false },
                },
              ],
            },
          });
        } else if (msg.method === "ping") {
          reply({ result: {} });
        } else {
          reply({ error: { code: -32601, message: `Method not found (auth ${auth})` } });
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const result = await runBundle(tmpDir, {
        "http-url": `http://127.0.0.1:${port}/mcp`,
        "http-headers": `Authorization: Bearer ${token}\nX-Api-Key: ${apiKey}`,
        "fail-on": "none",
      });
      assert.equal(result.code, 0, result.stdout);
      assert.ok(seen.includes(`Bearer ${token}`), "headers must reach the server");
      assert.ok(result.stdout.includes(`::add-mask::Bearer ${token}`));
      assert.ok(result.stdout.includes(`::add-mask::${token}`), "bare bearer credential must be masked too");
      assertNoSecret(result, token);
      assertNoSecret(result, apiKey);
      const report = JSON.parse(result.artifacts[0]) as AuditReport;
      assert.equal(report.server.name, `hdr-${REDACTED_SECRET}`);
      assert.equal(report.context.toolCount, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
