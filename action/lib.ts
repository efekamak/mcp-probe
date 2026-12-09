// Pure helpers for the GitHub Action entry point (action/index.ts).
// Kept free of side effects so they can be unit tested without running the Action.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  diffAuditReports,
  isValidAuditReport,
  MAX_DIFF_REPORT_BYTES,
  type AuditDiff,
} from "../src/diff.js";
import type { AuditReport } from "../src/types.js";

export const REDACTED_SECRET = "[REDACTED_SECRET]";

const MAX_INPUT_ENTRIES = 64;
const MAX_TOKEN_DELTA_LIMIT = 1_000_000;
// RFC 9110 token characters for header field names.
const HEADER_NAME_REGEX = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;
// Control characters other than horizontal tab are never valid in a header value.
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_FORBIDDEN_REGEX = /[\x00-\x08\x0A-\x1F\x7F]/;
// eslint-disable-next-line no-control-regex
const ENV_VALUE_FORBIDDEN_REGEX = /\x00/;
// Headers the Streamable HTTP transport manages itself; overriding them breaks the protocol.
const RESERVED_HEADER_NAMES = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "host",
  "mcp-protocol-version",
  "mcp-session-id",
  "transfer-encoding",
]);

type InputLine = { lineNo: number; text: string };

function meaningfulLines(raw: string): InputLine[] {
  const out: InputLine[] = [];
  const lines = raw.split(/\r\n|\n|\r/);
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i].trim();
    if (text.length === 0 || text.startsWith("#")) continue;
    out.push({ lineNo: i + 1, text });
  }
  return out;
}

/**
 * Returns every value-looking substring of the raw `http-headers` and `stdio-env` inputs
 * without validating them, so callers can mask secrets before strict parsing can fail.
 * For header values shaped like `<scheme> <credential>` (for example `Bearer abc`),
 * the bare credential is returned too, because servers often echo only the token.
 */
export function collectSecretCandidates(httpHeadersRaw: string, stdioEnvRaw: string): string[] {
  const secrets = new Set<string>();
  for (const { text } of meaningfulLines(httpHeadersRaw)) {
    const sep = text.indexOf(":");
    if (sep < 0) continue;
    const value = text.slice(sep + 1).trim();
    if (value.length === 0) continue;
    secrets.add(value);
    const schemeMatch = /^[A-Za-z][A-Za-z0-9._~+/-]*\s+(\S.*)$/.exec(value);
    if (schemeMatch && schemeMatch[1].trim().length > 0) {
      secrets.add(schemeMatch[1].trim());
    }
  }
  for (const { text } of meaningfulLines(stdioEnvRaw)) {
    const sep = text.indexOf("=");
    if (sep < 0) continue;
    const value = text.slice(sep + 1);
    if (value.length > 0) secrets.add(value);
  }
  return [...secrets];
}

/**
 * Parses newline-separated `Key: Value` pairs. Blank lines and lines starting with `#`
 * are ignored. Error messages never include header values.
 */
export function parseHttpHeadersInput(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  const lines = meaningfulLines(raw);
  if (lines.length > MAX_INPUT_ENTRIES) {
    throw new Error(`http-headers accepts at most ${MAX_INPUT_ENTRIES} entries.`);
  }
  for (const { lineNo, text } of lines) {
    const sep = text.indexOf(":");
    if (sep <= 0) {
      throw new Error(`http-headers line ${lineNo} must be in "Key: Value" format.`);
    }
    const name = text.slice(0, sep).trim();
    const value = text.slice(sep + 1).trim();
    if (!HEADER_NAME_REGEX.test(name)) {
      throw new Error(`http-headers line ${lineNo} has an invalid header name.`);
    }
    const lower = name.toLowerCase();
    if (RESERVED_HEADER_NAMES.has(lower)) {
      throw new Error(`http-headers line ${lineNo} sets reserved header "${lower}", which mcp-probe manages itself.`);
    }
    if (seen.has(lower)) {
      throw new Error(`http-headers line ${lineNo} duplicates header "${lower}".`);
    }
    if (value.length === 0) {
      throw new Error(
        `http-headers line ${lineNo} ("${lower}") has an empty value. Is the referenced secret available to this workflow run?`,
      );
    }
    if (HEADER_VALUE_FORBIDDEN_REGEX.test(value)) {
      throw new Error(`http-headers line ${lineNo} ("${lower}") contains control characters.`);
    }
    seen.add(lower);
    headers[name] = value;
  }
  return headers;
}

/**
 * Parses newline-separated `KEY=VALUE` pairs. Blank lines and lines starting with `#`
 * are ignored. Surrounding whitespace on each line is trimmed. Error messages never
 * include values.
 */
export function parseStdioEnvInput(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  const lines = meaningfulLines(raw);
  if (lines.length > MAX_INPUT_ENTRIES) {
    throw new Error(`stdio-env accepts at most ${MAX_INPUT_ENTRIES} entries.`);
  }
  for (const { lineNo, text } of lines) {
    const sep = text.indexOf("=");
    if (sep <= 0) {
      throw new Error(`stdio-env line ${lineNo} must be in KEY=VALUE format.`);
    }
    const key = text.slice(0, sep).trim();
    const value = text.slice(sep + 1);
    if (!ENV_KEY_REGEX.test(key)) {
      throw new Error(`stdio-env line ${lineNo} has an invalid variable name.`);
    }
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      throw new Error(`stdio-env line ${lineNo} duplicates variable "${key}".`);
    }
    if (ENV_VALUE_FORBIDDEN_REGEX.test(value)) {
      throw new Error(`stdio-env line ${lineNo} ("${key}") contains a null byte.`);
    }
    env[key] = value;
  }
  return env;
}

export type SecretRedactor = {
  readonly secretCount: number;
  redactText(text: string): string;
  redactDeep<T>(value: T): T;
};

/**
 * Builds a redactor that replaces every occurrence of each secret (plus its JSON-escaped
 * and URL-encoded forms) with `[REDACTED_SECRET]`. `redactDeep` rewrites string values in
 * plain objects and arrays while preserving numbers, booleans, nulls, and object keys, so
 * JSON and SARIF documents stay structurally valid after redaction.
 */
export function createSecretRedactor(secrets: Iterable<string>): SecretRedactor {
  const unique = new Set<string>();
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    unique.add(secret);
    variants.add(secret);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped !== secret) variants.add(jsonEscaped);
    const urlEncoded = encodeURIComponent(secret);
    if (urlEncoded !== secret) variants.add(urlEncoded);
  }
  // Longest first so a secret that contains another secret is removed whole.
  const ordered = [...variants].sort((a, b) => b.length - a.length);

  const redactText = (text: string): string => {
    if (typeof text !== "string" || ordered.length === 0) return text;
    let out = text;
    for (const v of ordered) {
      if (out.includes(v)) out = out.split(v).join(REDACTED_SECRET);
    }
    return out;
  };

  const redactDeepInner = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return redactText(value);
    if (value === null || typeof value !== "object" || depth > 64) return value;
    if (Array.isArray(value)) return value.map((item) => redactDeepInner(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeepInner(v, depth + 1);
    }
    return out;
  };

  return {
    secretCount: unique.size,
    redactText,
    redactDeep<T>(value: T): T {
      if (ordered.length === 0) return value;
      return redactDeepInner(value, 0) as T;
    },
  };
}

export function parseMaxTokenDeltaInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_TOKEN_DELTA_LIMIT) {
    throw new Error(`max-token-delta must be an integer between 0 and ${MAX_TOKEN_DELTA_LIMIT}.`);
  }
  return parsed;
}

export function parseBooleanInput(raw: string, name: string, defaultValue: boolean): boolean {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return defaultValue;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  throw new Error(`${name} must be true or false.`);
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Resolves `baseline-path` (relative paths resolve against GITHUB_WORKSPACE) and requires
 * the real path, after following symlinks, to sit inside GITHUB_WORKSPACE or RUNNER_TEMP.
 */
export async function resolveBaselinePath(
  input: string,
  roots: { workspaceDir: string; runnerTemp: string },
): Promise<string> {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new Error("baseline-path is empty.");
  }
  if (trimmed.includes("\0") || roots.workspaceDir.includes("\0") || roots.runnerTemp.includes("\0")) {
    throw new Error("baseline-path must not contain null bytes.");
  }
  const lexical = path.resolve(roots.workspaceDir, trimmed);
  let realTarget: string;
  try {
    realTarget = await fs.realpath(lexical);
  } catch {
    throw new Error("baseline-path does not exist or is not readable.");
  }

  const realRoots: string[] = [];
  for (const root of [roots.workspaceDir, roots.runnerTemp]) {
    if (root.trim().length === 0) continue;
    try {
      realRoots.push(await fs.realpath(path.resolve(root)));
    } catch {
      // A missing root cannot contain the baseline.
    }
  }
  if (!realRoots.some((root) => isInside(root, realTarget))) {
    throw new Error("baseline-path must resolve inside GITHUB_WORKSPACE or RUNNER_TEMP.");
  }
  return realTarget;
}

/** Reads and validates a baseline AuditReport with the same size cap as `mcp-probe diff`. */
export async function readBaselineReport(realPath: string): Promise<AuditReport> {
  const handle = await fs.open(realPath, "r");
  let raw: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("baseline-path is not a regular file.");
    }
    if (stat.size > MAX_DIFF_REPORT_BYTES) {
      throw new Error(`baseline-path report exceeds ${MAX_DIFF_REPORT_BYTES}-byte limit.`);
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buf, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    raw = buf.subarray(0, offset).toString("utf8");
  } finally {
    await handle.close();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("baseline-path does not contain valid JSON.");
  }
  if (!isValidAuditReport(parsed)) {
    throw new Error("baseline-path does not match mcp-probe AuditReport schemaVersion 1.");
  }
  return parsed;
}

export type BaselineGateResult = {
  diff: AuditDiff;
  /** Signed o200k_base (or bytes4) token delta, or null when tokenizers differ. */
  tokenDelta: number | null;
  breakingChanges: number;
  regressedChecks: number;
  /** Human-readable reasons the step should fail; empty when the gate passes. */
  failures: string[];
};

export function evaluateBaselineGate(
  base: AuditReport,
  head: AuditReport,
  options: { maxTokenDelta: number | null; failOnBreaking: boolean },
): BaselineGateResult {
  const baseTok = base.context.tokenizer ?? "o200k_base";
  const headTok = head.context.tokenizer ?? "o200k_base";
  if (options.maxTokenDelta !== null && baseTok !== headTok) {
    throw new Error(
      `max-token-delta cannot be applied (tokenizer mismatch: baseline=${baseTok}, current=${headTok}).`,
    );
  }

  const diff = diffAuditReports(
    base,
    head,
    options.maxTokenDelta !== null ? { maxTokenDelta: options.maxTokenDelta } : undefined,
  );
  const tokenDelta = diff.tokenDeltaComparable ? diff.estimatedTokensDelta : null;
  const breakingChanges = diff.breakingToolChanges.length;
  const regressedChecks = diff.newFailures.length;

  const failures: string[] = [];
  if (options.failOnBreaking) {
    if (breakingChanges > 0) {
      failures.push(`${breakingChanges} breaking tool schema change(s)`);
    }
    if (regressedChecks > 0) {
      failures.push(`${regressedChecks} newly failing check(s)`);
    }
    if (diff.newProviderErrors.length > 0) {
      failures.push(`${diff.newProviderErrors.length} new provider error(s)`);
    }
    if (diff.newSafetyErrors.length > 0) {
      failures.push(`${diff.newSafetyErrors.length} new safety error(s)`);
    }
  }
  if (diff.reasons.includes("token-delta") && options.maxTokenDelta !== null) {
    failures.push(
      `token delta +${diff.estimatedTokensDelta} exceeds max-token-delta ${options.maxTokenDelta}`,
    );
  }

  return { diff, tokenDelta, breakingChanges, regressedChecks, failures };
}
