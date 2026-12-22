# mcp-probe

Deterministic conformance, cross-provider tool schema compatibility, context token budget, and tool-poisoning audit CLI and GitHub Action for Model Context Protocol (MCP) servers.

Live daily scorecard of 35 official public MCP servers: [efekamak.github.io/mcp-probe](https://efekamak.github.io/mcp-probe/) (filters, search, and sort are kept in the URL, so any view can be shared as a link, for example `?transport=http&status=failed&sort=tokens-desc`).

## What it checks (zero LLM calls)

Connects directly to any MCP server over **stdio** or **Streamable HTTP** (`application/json` and `text/event-stream`) and runs 4 deterministic audit suites:

1. **JSON-RPC 2.0 & MCP protocol conformance**
   - `initialize` handshake (`protocolVersion`, `serverInfo`, `capabilities`) and `notifications/initialized`
   - `tools/list`, `prompts/list`, and `resources/list` validity (unique names, valid URIs, path-traversal checks)
   - Unknown method returns JSON-RPC `-32601`
   - Unknown `tools/call` handled cleanly with JSON-RPC error or `isError: true`
   - Invalid JSON-RPC request (`{"jsonrpc":"2.0","id":999001}`) and empty HTTP batch (`[]`) return `-32600`, never HTML (another JSON-RPC code is noted, not scored)
   - Malformed JSON returns `-32700` without leaking HTML stack traces
   - Server stays alive and responds to `ping` after negative probes
   - Stdio stdout framing cleanliness (flags stray non-JSON log lines that corrupt stdio clients)
2. **Cross-provider tool schema compatibility**
   - **OpenAI:** tool name regex `^[a-zA-Z0-9_-]{1,64}$`, root `type: "object"`, array `items`, non-empty `enum`, plus unscored notes on strict-mode readiness (`additionalProperties: false`)
   - **Anthropic (Claude):** tool name regex `^[a-zA-Z0-9_-]{1,128}$`, root `type: "object"`, descriptions
   - **Google Gemini:** tool name regex, root `type: "object"`, array `items`, top-level combinators, plus unscored notes (or warnings and failures under `--gemini-mode parameters`) for legacy `FunctionDeclaration.parameters` OpenAPI 3.0 restrictions (union `type` arrays, `$ref`, `$defs`, `oneOf`, `allOf`, `not`, `const`, `patternProperties`, `exclusiveMinimum`/`exclusiveMaximum`, `$schema`, `additionalProperties`, nested `anyOf`)
   - **Cursor:** tool name limits, 40-tool active budget warning, unscored notes on missing MCP safety annotations (`readOnlyHint`, `destructiveHint`; scored once under context)
   - **MCP 2025-06-18 static checks:** validates declared `outputSchema` object structure (`schema.output-schema`) and `annotations` hint field types (`schema.annotation-types`) without penalizing `2025-03-26` servers that omit them
3. **Context & token budget**
   - Serialized UTF-8 byte size and deterministic `o200k_base` BPE token count (or fast `ceil(bytes / 4)` via `--tokenizer bytes4`) of `tools/list` injected on every model turn, heaviest tools breakdown, missing or oversized descriptions, and missing MCP annotations
4. **Tool-poisoning & error hygiene**
   - Flags invisible zero-width / BiDi Unicode characters (`U+200B..200F`, `U+202A..202E`, `U+2060..206F`, `U+FEFF`)
   - Flags prompt-injection directives (`ignore previous instructions`, `do not tell the user`, `<IMPORTANT>`, `<system>`, sensitive credential file references, cross-tool shadowing phrases) across tool/prompt/resource metadata, `inputSchema`, `outputSchema`, and string `annotations`
   - Flags unredacted secret patterns or host user filesystem paths leaked in server error responses

## Scoring

Every audit starts at 100. Each check counts once, however many tools it affects:

| Result | Points |
| --- | --- |
| Failed safety check | -25 |
| Failed protocol check | -15 |
| Failed schema or context check | -12 |
| Warning | -4 |
| Note | 0 |

Grades: `A` from 92, `B` from 80, `C` from 68, `D` from 50, `F` below that.

A **note** marks something worth knowing that the server owner usually cannot or need not fix. It shows up in every output, but it never changes the score or status and never trips `--strict` or `fail-on: warn`. Notes cover:

- Provider rules that depend on how the client sends the schema, such as OpenAI strict mode and Gemini's legacy `parameters` subset. The two disagree on `additionalProperties`, so no tool with parameters can satisfy both.
- A well-formed JSON-RPC error with an unexpected code, an empty batch answered with HTTP 202, and unreadable stdio lines dropped without a reply. Official MCP SDK versions behave this way.

HTML error pages, HTTP 5xx responses, hangs, and crashes are still scored.

Notes were added in v0.6.0. Scores from earlier versions are not comparable, so regenerate stored `baseline-path` reports after upgrading.

## CLI usage

```bash
# Audit a local stdio MCP server
npx mcp-probe --stdio -- node ./dist/server.js

# Audit a published npm MCP server
npx mcp-probe --stdio -- npx -y @playwright/mcp

# Audit a Streamable HTTP MCP endpoint
npx mcp-probe --http http://127.0.0.1:3000/mcp

# Emit JSON, SARIF 2.1.0 (for GitHub Code Scanning), or Markdown summary
npx mcp-probe --stdio --sarif --sarif-out mcp-probe.sarif -- node ./dist/server.js
npx mcp-probe --stdio --json --strict -- node ./dist/server.js

# Diff two audit reports in CI (exits 1 on score drop, new failures/errors, breaking required/removed params, or token delta)
npx mcp-probe diff base-report.json head-report.json --max-token-delta 500
npx mcp-probe diff base-report.json head-report.json --markdown
```

Exit codes: `0` passed (or warned without `--strict`), `1` failed (or warned with `--strict`, or regression in `diff`), `2` usage or connection error.

### Diff gates: token budget vs breaking tool parameters

`mcp-probe diff` treats token-budget jumps (`--max-token-delta`) and tool-contract compatibility as separate gates so a breaking argument change cannot hide behind a flat token count:

```text
# 1. Breaking change with 0 token delta (exits 1 even with --max-token-delta 500)
#    `search_docs` changed `scope` from optional to required
mcp-probe diff v0.6.0  |  REGRESSION (breaking-tool-schema)
Score: 92 (A) -> 92 (A) [0]  |  Tools: 0  |  Tokens: 0  |  Bytes: 0

Breaking tool schema changes:
  [FAIL] search_docs (+required: scope)

# 2. Non-breaking optional addition (exits 0 when within --max-token-delta)
#    `search_docs` added optional `limit` parameter
mcp-probe diff v0.6.0  |  OK
Score: 92 (A) -> 92 (A) [0]  |  Tools: 0  |  Tokens: +12  |  Bytes: +48

Tool changes:
  [~MOD] search_docs (200 -> 212 tokens, +12)
```

## Use as a GitHub Action

```yaml
name: MCP audit

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: efekamak/mcp-probe@v0.6.0
        with:
          command: node
          args: '["dist/server.js"]'
```

### PR regression gate (baseline diff)

Pass `baseline-path` with a previous `mcp-probe` JSON report and the Action diffs it against the current run using the same engine as `mcp-probe diff`. The Job Summary shows the regular audit table with the diff (score delta, token delta, tool changes, and breaking tool parameter changes) right below it, so reviewers see the impact of a PR at a glance.

The simplest self-contained setup audits the PR base branch first and uses its report as the baseline:

```yaml
jobs:
  mcp-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.base_ref }}
          path: base
          persist-credentials: false

      - run: npm ci && npm run build
      - run: npm ci && npm run build
        working-directory: base

      - name: Audit base branch
        id: base
        uses: efekamak/mcp-probe@v0.6.0
        with:
          command: node
          args: '["dist/server.js"]'
          working-directory: base
          fail-on: none

      - name: Audit PR head against base
        id: head
        uses: efekamak/mcp-probe@v0.6.0
        with:
          command: node
          args: '["dist/server.js"]'
          baseline-path: ${{ steps.base.outputs.result-path }}
          max-token-delta: "500"
```

A report downloaded from a `main` branch artifact works the same way. `baseline-path` must resolve (after following symlinks) inside `GITHUB_WORKSPACE` or `RUNNER_TEMP`, must be at most 8 MiB, and must be a valid `mcp-probe` report.

Gating rules when `baseline-path` is set:

- `fail-on-breaking: true` (default) fails the step on breaking tool schema changes (a parameter became required, or a parameter was removed), newly failing checks, new provider errors, or new safety errors. Set it to `false` to only report them.
- `max-token-delta` fails the step when `tools/list` grew by more than that many tokens. It cannot be combined with a baseline produced by a different tokenizer.
- `fail-on` still applies to the current audit on its own. Use `fail-on: none` to gate only on regressions for a server that already has known failures.

### Authenticated servers (headers and env)

```yaml
      - uses: efekamak/mcp-probe@v0.6.0
        with:
          http-url: https://mcp.example.com/mcp
          http-headers: |
            Authorization: Bearer ${{ secrets.MCP_TOKEN }}
            X-Workspace: ${{ secrets.MCP_WORKSPACE_ID }}

      - uses: efekamak/mcp-probe@v0.6.0
        with:
          command: npx
          args: '["-y", "@example/mcp-server"]'
          stdio-env: |
            EXAMPLE_API_KEY=${{ secrets.EXAMPLE_API_KEY }}
```

Every non-empty value in `http-headers` and `stdio-env` (and the bare credential after an auth scheme such as `Bearer`) is registered with `core.setSecret` before any other work, and is redacted as `[REDACTED_SECRET]` from the JSON report, SARIF report, Job Summary, outputs, and failure messages, even if the server echoes it back. Because every value is treated as a secret, avoid passing very short non-secret values (such as `1`) through these inputs, since every occurrence of them is masked too. Blank lines and lines starting with `#` are ignored. Header names are validated, duplicates are rejected, and protocol headers managed by mcp-probe (`content-type`, `accept`, `mcp-session-id`, `mcp-protocol-version`, and similar) cannot be overridden. An empty header value fails the step, which usually means the secret is not available to the workflow run (for example on pull requests from forks).

### Action inputs

| Input | Default | Description |
| --- | --- | --- |
| `command` | `""` | Executable for stdio transport (`node`, `npx`, `python`, etc.). |
| `args` | `""` | JSON array or whitespace-separated args for `command`. |
| `http-url` | `""` | Streamable HTTP MCP endpoint URL (alternative to `command`). |
| `working-directory` | `.` | Relative working directory inside `GITHUB_WORKSPACE`. |
| `timeout-ms` | `15000` | Per-step timeout in milliseconds (`500` to `120000`). |
| `fail-on` | `fail` | Failure threshold: `fail`, `warn`, or `none`. |
| `tokenizer` | `o200k_base` | Token counter for context budget: `o200k_base` or `bytes4`. |
| `gemini-mode` | `json-schema` | Gemini schema mode: `json-schema` (`parametersJsonSchema`) or `parameters` (strict legacy OpenAPI subset). |
| `http-headers` | `""` | Newline-separated `Key: Value` headers for authenticated Streamable HTTP endpoints. Requires `http-url`. Values are masked and redacted. |
| `stdio-env` | `""` | Newline-separated `KEY=VALUE` environment variables for the stdio server. Requires `command`. Values are masked and redacted. |
| `baseline-path` | `""` | Previous `mcp-probe` JSON report to diff against (inside `GITHUB_WORKSPACE` or `RUNNER_TEMP`). |
| `max-token-delta` | `""` | Maximum allowed `tools/list` token increase versus `baseline-path` (`0` to `1000000`). Requires `baseline-path`. |
| `fail-on-breaking` | `true` | With `baseline-path`, fail on breaking tool schema changes, newly failing checks, new provider errors, or new safety errors. |

### Action outputs

| Output | Description |
| --- | --- |
| `status` | `passed`, `warned`, `failed`, or `error`. |
| `score` | Numeric score (`0` to `100`). |
| `grade` | Letter grade (`A` to `F`). |
| `tool-count` | Number of tools exposed by `tools/list`. |
| `estimated-tokens` | Estimated context tokens consumed by `tools/list`. |
| `failed-checks` | Number of failed checks. |
| `result-path` | Path under `RUNNER_TEMP` to the JSON audit report. |
| `sarif-path` | Path under `RUNNER_TEMP` to the SARIF 2.1.0 report for GitHub Code Scanning. |
| `token-delta` | Signed token delta versus `baseline-path` (for example `-12` or `340`). Empty without a baseline or when the tokenizers differ. |
| `breaking-changes` | Number of tools with breaking schema changes versus `baseline-path` (`0` without a baseline). |
| `regressed-checks` | Number of checks that newly fail versus `baseline-path` (`0` without a baseline). |

## Security boundaries

- Spawns stdio targets with `shell: false` (resolving `npm`/`npx` directly via `npm-cli.js`/`npx-cli.js` so Windows works without `cmd.exe`).
- Strips host environment secrets (`GITHUB_TOKEN`, OIDC, API keys) from child processes unless explicitly passed via `--env` (CLI) or `stdio-env` (Action).
- In the Action, masks every `http-headers` and `stdio-env` value with `core.setSecret` and redacts it from all reports, summaries, and outputs.
- Scrubs detected secret patterns and host user paths from serialized reports and summaries.
- Auditing an untrusted third-party MCP server still executes that server's process under the current user (not a VM sandbox).

## Local development

```bash
npm ci
npm run check
npm run build
npm run action:build
npm run action:verify
npm test
```
