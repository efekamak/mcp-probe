import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SAFE_SLUG_REGEX, validateCatalog, type CatalogFile } from "../scripts/catalog.js";

const CATALOG_PATH = path.join(process.cwd(), "catalog", "servers.json");

const ORIGINAL_28_IDS = [
  "openai-docs-mcp",
  "claude-code-docs-mcp",
  "claude-platform-docs-mcp",
  "mcp-spec-docs-mcp",
  "google-developer-knowledge-mcp",
  "aws-knowledge-mcp",
  "cloudflare-docs-mcp",
  "microsoft-learn-mcp",
  "huggingface-mcp",
  "firecrawl-mcp",
  "langchain-docs-mcp",
  "langfuse-docs-mcp",
  "deepwiki-mcp",
  "context7-http-mcp",
  "exa-http-mcp",
  "svelte-mcp",
  "bun-docs-mcp",
  "neon-docs-mcp",
  "astro-docs-mcp",
  "nuxt-docs-mcp",
  "playwright-mcp",
  "chrome-devtools-mcp",
  "context7-mcp",
  "mcp-server-filesystem",
  "mcp-server-memory",
  "mcp-server-everything",
  "mcp-server-sequential-thinking",
  "mastra-docs-mcp",
];

const NEW_IN_V050 = [
  "grep-mcp",
  "livekit-docs-mcp",
  "nuxt-ui-mcp",
  "gradio-docs-mcp",
  "llamaindex-docs-mcp",
  "next-devtools-mcp",
  "angular-cli-mcp",
];

async function loadCatalog(): Promise<CatalogFile> {
  return validateCatalog(JSON.parse(await fs.readFile(CATALOG_PATH, "utf8")) as unknown);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("catalog/servers.json", () => {
  it("validates with 35 unique servers: the original 28 plus the 7 added in v0.5.0", async () => {
    const catalog = await loadCatalog();
    const ids = catalog.servers.map((s) => s.id);
    assert.equal(catalog.servers.length, 35);
    assert.equal(new Set(ids).size, ids.length, "ids must be unique");
    assert.equal(new Set(catalog.servers.map((s) => s.name.toLowerCase())).size, ids.length, "names must be unique");
    for (const id of [...ORIGINAL_28_IDS, ...NEW_IN_V050]) {
      assert.ok(ids.includes(id), `missing ${id}`);
    }
    // Original entries keep their relative order.
    const originalPositions = ORIGINAL_28_IDS.map((id) => ids.indexOf(id));
    assert.deepEqual(originalPositions, [...originalPositions].sort((a, b) => a - b));
    for (const srv of catalog.servers) {
      assert.match(srv.id, SAFE_SLUG_REGEX);
      if (srv.transport === "http") {
        assert.equal(new URL(srv.url).protocol, "https:");
      } else {
        assert.equal(srv.command, "npx");
        assert.equal(srv.args[0], "-y", `${srv.id} must run npx non-interactively`);
      }
    }
    const transports = catalog.servers.reduce<Record<string, number>>((acc, s) => {
      acc[s.transport] = (acc[s.transport] ?? 0) + 1;
      return acc;
    }, {});
    assert.deepEqual(transports, { http: 25, stdio: 10 });
  });

  it("rejects duplicate, insecure, or unsafe entries", async () => {
    const catalog = await loadCatalog();
    const httpEntry = catalog.servers.find((s) => s.transport === "http")!;
    const stdioEntry = catalog.servers.find((s) => s.transport === "stdio")!;
    const mutate = (fn: (c: CatalogFile) => void): CatalogFile => {
      const c = clone(catalog);
      fn(c);
      return c;
    };

    const cases: Array<[string, unknown, RegExp]> = [
      ["not an object", [], /schemaVersion 1/],
      ["wrong schemaVersion", { schemaVersion: 2, servers: [] }, /schemaVersion 1/],
      ["duplicate id", mutate((c) => c.servers.push({ ...clone(httpEntry), name: "Other", url: "https://other.example.com/mcp" })), /id "[a-z0-9-]+" is duplicated/],
      ["duplicate name", mutate((c) => c.servers.push({ ...clone(httpEntry), id: "copy-mcp", url: "https://other.example.com/mcp" })), /name ".+" is duplicated/],
      ["duplicate url", mutate((c) => c.servers.push({ ...clone(httpEntry), id: "copy-mcp", name: "Copy" })), /url duplicates another entry/],
      ["unsafe id", mutate((c) => (c.servers[0].id = "../etc")), /id must match/],
      ["plain http url", mutate((c) => Object.assign(c.servers[0], { url: "http://insecure.example.com/mcp" })), /url must be an https URL/],
      ["credentials in url", mutate((c) => Object.assign(c.servers[0], { url: "https://u:p@x.example.com/mcp" })), /url must be an https URL/],
      ["javascript repositoryUrl", mutate((c) => (c.servers[0].repositoryUrl = "javascript:alert(1)")), /repositoryUrl must be an https URL/],
      ["shell command", mutate((c) => c.servers.push({ ...clone(stdioEntry), id: "sh-mcp", name: "Sh", command: "bash", args: ["-c", "id"] })), /command must be one of: npx/],
      ["shell metacharacters", mutate((c) => c.servers.push({ ...clone(stdioEntry), id: "meta-mcp", name: "Meta", args: ["-y", "pkg;rm -rf /"] })), /args must be a non-empty array of safe strings/],
      ["empty args", mutate((c) => c.servers.push({ ...clone(stdioEntry), id: "empty-mcp", name: "Empty", args: [] })), /args must be a non-empty array/],
      ["unknown transport", mutate((c) => ((c.servers[0] as { transport: string }).transport = "sse")), /transport must be "http" or "stdio"/],
      ["mixed fields", mutate((c) => Object.assign(c.servers[0], { command: "npx" })), /is http and must not set "command"/],
      ["untrimmed name", mutate((c) => (c.servers[0].name = " Padded ")), /name must be non-empty trimmed text/],
    ];
    for (const [label, input, expected] of cases) {
      assert.throws(() => validateCatalog(input), expected, label);
    }
  });
});
