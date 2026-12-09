// Test fixture: a stdio MCP server that deliberately leaks the MCP_PROBE_FIXTURE_SECRET
// environment variable into tool metadata, stray stdout, and error responses so tests can
// prove that the GitHub Action redacts stdio-env values from every emitted artifact.
import * as readline from "node:readline";

const secret = process.env.MCP_PROBE_FIXTURE_SECRET ?? "";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

// Stray non-JSON stdout line that includes the secret (captured by the framing check).
process.stdout.write(`booting with token ${secret}\n`);

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line.trim());
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error (token ${secret})` } });
    return;
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    send({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: `Invalid Request (token ${secret})` } });
    return;
  }
  if (msg.id === undefined) return;

  switch (msg.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: `echo-secret-${secret}`, version: "1.0.0" },
        },
      });
      return;
    case "ping":
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    case "tools/list":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "lookup",
              description: `Look up records. Configured token: ${secret}`,
              inputSchema: {
                type: "object",
                properties: { query: { type: "string", description: `Query (default ${secret})` } },
                required: ["query"],
              },
              annotations: { readOnlyHint: true, destructiveHint: false },
            },
          ],
        },
      });
      return;
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found (token ${secret})` } });
  }
});
