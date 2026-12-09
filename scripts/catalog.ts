// Shared catalog/servers.json schema and validation (used by run-scorecard.ts and tests).

export type CatalogStdioServer = {
  id: string;
  name: string;
  package: string;
  repositoryUrl?: string | null;
  transport: "stdio";
  command: string;
  args: string[];
};

export type CatalogHttpServer = {
  id: string;
  name: string;
  package: string;
  repositoryUrl?: string | null;
  transport: "http";
  url: string;
};

export type CatalogServer = CatalogStdioServer | CatalogHttpServer;

export type CatalogFile = {
  schemaVersion: 1;
  servers: CatalogServer[];
};

export const SAFE_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Only package runners that resolve published packages; never shells or arbitrary binaries.
const ALLOWED_STDIO_COMMANDS = new Set(["npx"]);
const ALLOWED_ARG_PLACEHOLDERS = new Set(["__TEMP_DIR__"]);
const SAFE_ARG_REGEX = /^[A-Za-z0-9@._/:=+-]{1,200}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

function isCleanText(value: unknown, maxLen: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    value === value.trim() &&
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x1F\x7F]/.test(value)
  );
}

/**
 * Validates a parsed catalog document and returns it typed. Throws with every problem found,
 * so a bad pull request to catalog/servers.json fails loudly before the daily scorecard runs.
 */
export function validateCatalog(candidate: unknown): CatalogFile {
  const problems: string[] = [];
  if (!isRecord(candidate) || candidate.schemaVersion !== 1 || !Array.isArray(candidate.servers)) {
    throw new Error("catalog must be an object with schemaVersion 1 and a servers array.");
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const seenTargets = new Set<string>();

  candidate.servers.forEach((srv: unknown, idx: number) => {
    const where = `servers[${idx}]`;
    if (!isRecord(srv)) {
      problems.push(`${where} must be an object.`);
      return;
    }
    const id = srv.id;
    if (typeof id !== "string" || !SAFE_SLUG_REGEX.test(id)) {
      problems.push(`${where}.id must match ${SAFE_SLUG_REGEX}.`);
    } else if (seenIds.has(id)) {
      problems.push(`${where}.id "${id}" is duplicated.`);
    } else {
      seenIds.add(id);
    }
    if (!isCleanText(srv.name, 80)) {
      problems.push(`${where}.name must be non-empty trimmed text (max 80 chars).`);
    } else if (seenNames.has(srv.name.toLowerCase())) {
      problems.push(`${where}.name "${srv.name}" is duplicated.`);
    } else {
      seenNames.add(srv.name.toLowerCase());
    }
    if (!isCleanText(srv.package, 120)) {
      problems.push(`${where}.package must be non-empty trimmed text (max 120 chars).`);
    }
    if (srv.repositoryUrl !== undefined && srv.repositoryUrl !== null && !isHttpsUrl(srv.repositoryUrl)) {
      problems.push(`${where}.repositoryUrl must be an https URL without credentials.`);
    }

    if (srv.transport === "http") {
      if (!isHttpsUrl(srv.url)) {
        problems.push(`${where}.url must be an https URL without credentials.`);
      } else {
        const key = `http:${new URL(srv.url).href}`;
        if (seenTargets.has(key)) problems.push(`${where}.url duplicates another entry.`);
        seenTargets.add(key);
      }
      for (const extra of ["command", "args"]) {
        if (extra in srv) problems.push(`${where} is http and must not set "${extra}".`);
      }
    } else if (srv.transport === "stdio") {
      if (typeof srv.command !== "string" || !ALLOWED_STDIO_COMMANDS.has(srv.command)) {
        problems.push(`${where}.command must be one of: ${[...ALLOWED_STDIO_COMMANDS].join(", ")}.`);
      }
      const args = srv.args;
      if (
        !Array.isArray(args) ||
        args.length === 0 ||
        !args.every(
          (a) => typeof a === "string" && (ALLOWED_ARG_PLACEHOLDERS.has(a) || SAFE_ARG_REGEX.test(a)),
        )
      ) {
        problems.push(`${where}.args must be a non-empty array of safe strings.`);
      } else {
        const key = `stdio:${String(srv.command)} ${args.join(" ")}`;
        if (seenTargets.has(key)) problems.push(`${where} duplicates another stdio command.`);
        seenTargets.add(key);
      }
      if ("url" in srv) problems.push(`${where} is stdio and must not set "url".`);
    } else {
      problems.push(`${where}.transport must be "http" or "stdio".`);
    }
  });

  if (problems.length > 0) {
    throw new Error(`Invalid catalog/servers.json:\n- ${problems.join("\n- ")}`);
  }
  return candidate as CatalogFile;
}
