import assert from "node:assert/strict";
import * as http from "node:http";
import { describe, it } from "node:test";
import { runSchemaChecks } from "../src/checks/schema.js";
import { diffAuditReports, isValidAuditReport } from "../src/diff.js";
import { formatMarkdownSummary, formatTerminalReport } from "../src/format.js";
import { probeMcpServer } from "../src/runner.js";
import { toSarifReport } from "../src/sarif.js";
import type { AuditReport, CheckResult, McpTool } from "../src/types.js";

type Reply = { status: number; body?: unknown } | "hang";
type NegativeReplies = { invalid: Reply; emptyBatch: Reply; malformed: Reply; unknownMethod?: Reply };

const rpcError = (code: number, status = 400): Reply => ({
  status,
  body: { jsonrpc: "2.0", id: null, error: { code, message: "rejected" } },
});

const SPEC_REPLIES: NegativeReplies = {
  invalid: rpcError(-32600),
  emptyBatch: rpcError(-32600),
  malformed: rpcError(-32700),
};

const TOOL: McpTool = {
  name: "search_docs",
  description: "Search the docs.",
  inputSchema: {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    additionalProperties: false,
    properties: { query: { type: "string" }, limit: { type: "integer", exclusiveMinimum: 0 } },
    required: ["query"],
  },
  annotations: { readOnlyHint: true },
};

async function audit(replies: NegativeReplies, tools: McpTool[] = [TOOL]): Promise<AuditReport> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const reply = (r: Reply) => {
        if (r === "hang") return;
        res.writeHead(r.status, r.body === undefined ? {} : { "content-type": "application/json" });
        res.end(r.body === undefined ? undefined : JSON.stringify(r.body));
      };
      if (req.method !== "POST") return reply({ status: 204 });
      let msg: { id?: unknown; method?: unknown };
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof msg;
      } catch {
        return reply(replies.malformed);
      }
      if (Array.isArray(msg)) return reply(replies.emptyBatch);
      if (typeof msg.method !== "string") return reply(replies.invalid);
      if (msg.id === undefined) return reply({ status: 202 });
      const result = (value: unknown) => reply({ status: 200, body: { jsonrpc: "2.0", id: msg.id, result: value } });
      const error = (code: number) =>
        reply({ status: 200, body: { jsonrpc: "2.0", id: msg.id, error: { code, message: "rejected" } } });
      switch (msg.method) {
        case "initialize":
          return result({
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "scoring-fixture", version: "1.0.0" },
          });
        case "ping":
          return result({});
        case "tools/list":
          return result({ tools });
        case "tools/call":
          return error(-32602);
        default:
          return replies.unknownMethod ? reply(replies.unknownMethod) : error(-32601);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as import("node:net").AddressInfo;
  try {
    return await probeMcpServer({ transport: "http", url: `http://127.0.0.1:${port}/mcp` }, { stepTimeoutMs: 1_000 });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const check = (report: AuditReport, id: string): CheckResult => {
  const found = report.checks.find((c) => c.id === id);
  assert.ok(found, `missing check ${id}`);
  return found;
};

describe("scoring", () => {
  it("lets a tool with parameters pass every provider, whatever it says about additionalProperties", () => {
    const properties = { query: { type: "string" } };
    for (const extra of [{}, { additionalProperties: false }, { additionalProperties: true }]) {
      const tool: McpTool = { ...TOOL, inputSchema: { type: "object", properties, ...extra } };
      const { checks } = runSchemaChecks([tool]);
      for (const c of checks.filter((x) => x.id.startsWith("schema.compat-"))) {
        assert.equal(c.status, "pass", `${c.id} with ${JSON.stringify(extra)}`);
      }
    }
  });

  it("keeps the strict legacy Gemini mode scored", () => {
    const { providers, checks } = runSchemaChecks([TOOL], { geminiMode: "parameters" });
    assert.equal(checks.find((c) => c.id === "schema.compat-gemini")?.status, "fail");
    assert.equal(providers.gemini.errors, 1);
    assert.equal(providers.gemini.warnings, 2);
    assert.equal(providers.gemini.notes, undefined);
  });

  it("scores a server with the official SDK error codes 100 and keeps the notes visible", async () => {
    const report = await audit({
      invalid: rpcError(-32700),
      emptyBatch: { status: 202 },
      malformed: rpcError(-32600),
      unknownMethod: rpcError(-32602),
    });
    assert.equal(report.status, "passed");
    assert.equal(report.score, 100);
    const noted = ["invalid-jsonrpc", "empty-batch", "malformed-json", "unknown-method"].map((id) => `protocol.${id}`);
    for (const id of noted) {
      assert.equal(check(report, id).status, "pass", id);
      assert.equal(check(report, id).notes?.length, 1, id);
    }

    const terminal = formatTerminalReport(report);
    assert.match(terminal, /\[NOTE\] Invalid JSON-RPC request returns -32600/);
    assert.doesNotMatch(terminal, /\[PASS\] Invalid JSON-RPC request returns -32600/);
    assert.match(formatMarkdownSummary(report), /<code>note<\/code><\/td><td>Empty JSON-RPC batch/);
    const results = toSarifReport(report).runs[0].results;
    assert.ok(noted.every((id) => results.some((r) => r.ruleId === id && r.level === "note")));
    assert.ok(results.every((r) => r.level === "note"));
  });

  it("still fails handlers that break, hang, or answer with HTTP 5xx", async () => {
    const broken = await audit({ ...SPEC_REPLIES, invalid: rpcError(-32603, 500), malformed: { status: 500, body: { oops: 1 } } });
    assert.equal(check(broken, "protocol.invalid-jsonrpc").status, "fail");
    assert.equal(check(broken, "protocol.malformed-json").status, "fail");
    assert.equal(broken.status, "failed");

    const hanging = await audit({ ...SPEC_REPLIES, malformed: "hang", emptyBatch: { status: 202, body: { ok: true } } });
    assert.equal(check(hanging, "protocol.malformed-json").status, "fail");
    assert.equal(check(hanging, "protocol.empty-batch").status, "fail", "only an empty 202 is noted");
  });

  const stdioServer = (onUnreadableLine: string) =>
    [
      "import * as readline from 'node:readline';",
      "const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n');",
      "readline.createInterface({ input: process.stdin }).on('line', (line) => {",
      `  let m; try { m = JSON.parse(line); } catch { ${onUnreadableLine} }`,
      "  if (typeof m.method !== 'string' || m.id === undefined) return;",
      "  if (m.method === 'initialize') send(m.id, { result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'quiet', version: '1.0.0' } } });",
      "  else if (m.method === 'tools/list') send(m.id, { result: { tools: [] } });",
      "  else if (m.method === 'ping') send(m.id, { result: {} });",
      "  else send(m.id, { error: { code: -32601, message: 'Method not found' } });",
      "});",
    ].join("\n");
  const auditStdio = (script: string) =>
    probeMcpServer(
      { transport: "stdio", command: "node", args: ["--input-type=module", "-e", script] },
      { stepTimeoutMs: 1_000 },
    );

  it("only notes stdio servers that drop unreadable lines, as the SDK transports do", async () => {
    const report = await auditStdio(stdioServer("return;"));
    for (const id of ["protocol.invalid-jsonrpc", "protocol.malformed-json"]) {
      assert.equal(check(report, id).status, "pass", id);
      assert.equal(check(report, id).notes?.length, 1, id);
    }
    assert.equal(report.score, 100);
  });

  it("still fails stdio servers that crash or hang on an unreadable line", async () => {
    for (const reaction of ["process.exit(1);", "while (true) {}"]) {
      const report = await auditStdio(stdioServer(reaction));
      assert.equal(report.status, "failed", reaction);
      assert.ok(report.score <= 85, `${reaction} scored ${report.score}`);
    }
  });

  it("deducts missing annotations once", async () => {
    const { annotations: _omitted, ...bare } = TOOL;
    const report = await audit(SPEC_REPLIES, [bare]);
    assert.equal(report.score, 96);
    assert.equal(check(report, "context.tool-annotations").status, "warn");
    assert.equal(check(report, "schema.compat-cursor").status, "pass");
  });

  it("keeps reports readable by v0.5.0, which only accepts fail and warn provider issues", async () => {
    const report = await audit(SPEC_REPLIES);
    assert.ok((report.providers.gemini.notes?.length ?? 0) > 0);
    for (const p of Object.values(report.providers)) {
      assert.ok(p.issues.every((i) => i.severity === "fail" || i.severity === "warn"));
    }
    assert.ok(report.checks.every((c) => ["pass", "warn", "fail", "skip"].includes(c.status)));
    assert.ok(isValidAuditReport(JSON.parse(JSON.stringify(report))));
    assert.equal(diffAuditReports(report, report).scoreDelta, 0);
  });
});
