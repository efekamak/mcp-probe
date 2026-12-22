import type {
  CheckResult,
  GeminiSchemaMode,
  McpTool,
  ProviderCompatibility,
  ProviderId,
  ProviderIssue,
  ProviderNote,
} from "../types.js";

/** `note` findings are reported but never affect the check status or the score. */
type SchemaFinding = Omit<ProviderIssue, "severity"> & { severity: "fail" | "warn" | "note" };

const OPENAI_NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const ANTHROPIC_NAME_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const GEMINI_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/;
const CURSOR_TOOL_CAP = 40;
const MAX_SCHEMA_DEPTH = 20;

const GEMINI_FAIL_KEYWORDS = [
  "$ref",
  "$defs",
  "definitions",
  "oneOf",
  "allOf",
  "not",
  "const",
  "patternProperties",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "dependentRequired",
  "unevaluatedProperties",
] as const;

// Note: `default` is officially supported by Gemini's Schema protobuf (field 25) and Vertex AI.
const GEMINI_WARN_KEYWORDS = ["$schema", "additionalProperties"] as const;

const OPENAI_UNSUPPORTED_KEYWORDS = [
  "oneOf",
  "not",
  "patternProperties",
  "dependentRequired",
  "unevaluatedProperties",
] as const;

function walkSchema(
  node: unknown,
  currentPath: string,
  depth: number,
  visitor: (obj: Record<string, unknown>, schemaPath: string) => void,
): void {
  if (!node || typeof node !== "object" || Array.isArray(node) || depth > MAX_SCHEMA_DEPTH) {
    return;
  }
  const obj = node as Record<string, unknown>;
  visitor(obj, currentPath);

  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    for (const [prop, child] of Object.entries(obj.properties as Record<string, unknown>)) {
      walkSchema(child, `${currentPath}.properties.${prop}`, depth + 1, visitor);
    }
  }
  if (obj.items && typeof obj.items === "object") {
    if (Array.isArray(obj.items)) {
      obj.items.forEach((child, i) => walkSchema(child, `${currentPath}.items[${i}]`, depth + 1, visitor));
    } else {
      walkSchema(obj.items, `${currentPath}.items`, depth + 1, visitor);
    }
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(obj[key])) {
      (obj[key] as unknown[]).forEach((child, i) =>
        walkSchema(child, `${currentPath}.${key}[${i}]`, depth + 1, visitor),
      );
    }
  }
  if (obj.additionalProperties && typeof obj.additionalProperties === "object") {
    walkSchema(obj.additionalProperties, `${currentPath}.additionalProperties`, depth + 1, visitor);
  }
  if (obj.$defs && typeof obj.$defs === "object" && !Array.isArray(obj.$defs)) {
    for (const [defName, child] of Object.entries(obj.$defs as Record<string, unknown>)) {
      walkSchema(child, `${currentPath}.$defs.${defName}`, depth + 1, visitor);
    }
  }
  if (obj.definitions && typeof obj.definitions === "object" && !Array.isArray(obj.definitions)) {
    for (const [defName, child] of Object.entries(obj.definitions as Record<string, unknown>)) {
      walkSchema(child, `${currentPath}.definitions.${defName}`, depth + 1, visitor);
    }
  }
  if (Array.isArray(obj.prefixItems)) {
    obj.prefixItems.forEach((child, i) =>
      walkSchema(child, `${currentPath}.prefixItems[${i}]`, depth + 1, visitor),
    );
  }
}

function checkToolForProvider(
  tool: McpTool,
  provider: ProviderId,
  geminiMode: GeminiSchemaMode,
): SchemaFinding[] {
  const issues: SchemaFinding[] = [];
  const schema = tool.inputSchema;

  // Name validation per provider
  if (provider === "openai" && !OPENAI_NAME_REGEX.test(tool.name)) {
    issues.push({
      tool: tool.name,
      rule: "openai.tool-name",
      severity: "fail",
      message: `Tool name "${tool.name}" violates OpenAI pattern ^[a-zA-Z0-9_-]{1,64}$.`,
    });
  } else if (provider === "anthropic" && !ANTHROPIC_NAME_REGEX.test(tool.name)) {
    issues.push({
      tool: tool.name,
      rule: "anthropic.tool-name",
      severity: "fail",
      message: `Tool name "${tool.name}" violates Anthropic pattern ^[a-zA-Z0-9_-]{1,128}$.`,
    });
  } else if (provider === "gemini" && !GEMINI_NAME_REGEX.test(tool.name)) {
    issues.push({
      tool: tool.name,
      rule: "gemini.tool-name",
      severity: "fail",
      message: `Tool name "${tool.name}" must start with a letter or underscore and match ^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$.`,
    });
  } else if (provider === "cursor" && (/\s/.test(tool.name) || tool.name.length > 64)) {
    issues.push({
      tool: tool.name,
      rule: "cursor.tool-name",
      severity: "fail",
      message: `Tool name "${tool.name}" contains whitespace or exceeds 64 characters.`,
    });
  }

  // Root schema validation
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    issues.push({
      tool: tool.name,
      rule: `${provider}.root-schema`,
      severity: "fail",
      message: "Tool is missing an object inputSchema.",
      path: "$",
    });
    return issues;
  }

  if (schema.type !== "object") {
    issues.push({
      tool: tool.name,
      rule: `${provider}.root-type-object`,
      severity: "fail",
      message: `Root inputSchema.type must be "object" (got ${JSON.stringify(schema.type)}).`,
      path: "$",
    });
  }

  // Top-level combinators rejected by OpenAI / Anthropic / Gemini
  if (provider !== "cursor") {
    for (const kw of ["oneOf", "anyOf", "allOf", "not"] as const) {
      if (schema[kw] !== undefined) {
        issues.push({
          tool: tool.name,
          rule: `${provider}.root-combinator`,
          severity: "fail",
          message: `Top-level "${kw}" on tool inputSchema is rejected by ${provider}.`,
          path: `$.${kw}`,
        });
      }
    }
  }

  if (
    provider === "anthropic" &&
    (typeof tool.description !== "string" || tool.description.trim().length === 0)
  ) {
    issues.push({
      tool: tool.name,
      rule: "anthropic.description",
      severity: "warn",
      message: "Tool is missing a description (hurts Claude tool selection).",
    });
  }

  if (provider === "cursor") {
    const hasValidAnnotations = Boolean(
      tool.annotations &&
        typeof tool.annotations === "object" &&
        !Array.isArray(tool.annotations) &&
        Object.keys(tool.annotations).length > 0,
    );
    if (!hasValidAnnotations) {
      issues.push({
        tool: tool.name,
        rule: "cursor.annotations",
        // Scored once, by context.tool-annotations.
        severity: "note",
        message: "Tool does not declare MCP safety annotations (readOnlyHint / destructiveHint).",
      });
    }
  }

  // Deep schema walk
  const seenProviderRulePath = new Set<string>();
  const addUnique = (issue: SchemaFinding) => {
    const key = `${issue.rule}|${issue.path ?? ""}`;
    if (seenProviderRulePath.has(key)) return;
    seenProviderRulePath.add(key);
    issues.push(issue);
  };

  walkSchema(schema, "$", 0, (obj, schemaPath) => {
    if (provider === "openai") {
      if (obj.type === "array" && (!obj.items || typeof obj.items !== "object")) {
        addUnique({
          tool: tool.name,
          rule: "openai.array-items",
          severity: "fail",
          message: "Array schema is missing required \"items\" definition.",
          path: schemaPath,
        });
      }
      if (Array.isArray(obj.enum) && obj.enum.length === 0) {
        addUnique({
          tool: tool.name,
          rule: "openai.empty-enum",
          severity: "fail",
          message: "Empty enum array is rejected by OpenAI.",
          path: `${schemaPath}.enum`,
        });
      }
      for (const kw of OPENAI_UNSUPPORTED_KEYWORDS) {
        if (obj[kw] !== undefined && !(schemaPath === "$" && (kw === "oneOf" || kw === "not"))) {
          addUnique({
            tool: tool.name,
            rule: `openai.keyword-${kw}`,
            severity: "note",
            message: `Schema keyword "${kw}" is unsupported in OpenAI strict tool schemas.`,
            path: `${schemaPath}.${kw}`,
          });
        }
      }
      if (obj.type === "object" && obj.properties !== undefined && obj.additionalProperties !== false) {
        addUnique({
          tool: tool.name,
          rule: "openai.strict-additional-properties",
          // strict: true is opt-in, and Gemini's OpenAPI subset rejects the same keyword.
          severity: "note",
          message: "Object schema omits additionalProperties: false (incompatible with OpenAI strict: true).",
          path: schemaPath,
        });
      }
    }

    if (provider === "gemini") {
      // parametersJsonSchema accepts these keywords, so they only count in legacy "parameters" mode.
      const legacyParamsSeverity = geminiMode === "parameters" ? "fail" : "note";
      const legacyParamsWarning = geminiMode === "parameters" ? "warn" : "note";
      if (Array.isArray(obj.type)) {
        addUnique({
          tool: tool.name,
          rule: "gemini.union-type-array",
          severity: legacyParamsSeverity,
          message: `JSON Schema union type array ${JSON.stringify(obj.type)} is rejected by Gemini FunctionDeclaration.parameters (OpenAPI 3.0 subset); accepted by parametersJsonSchema.`,
          path: `${schemaPath}.type`,
          fix: "Use a single primitive type for FunctionDeclaration.parameters compatibility, or have clients send parametersJsonSchema.",
        });
      }
      for (const kw of GEMINI_FAIL_KEYWORDS) {
        if (obj[kw] !== undefined && !(schemaPath === "$" && (kw === "oneOf" || kw === "allOf" || kw === "not"))) {
          const fix =
            kw === "exclusiveMinimum"
              ? "Replace exclusiveMinimum with inclusive minimum (for integers, use minimum: N + 1) for FunctionDeclaration.parameters compatibility."
              : kw === "exclusiveMaximum"
                ? "Replace exclusiveMaximum with inclusive maximum (for integers, use maximum: N - 1) for FunctionDeclaration.parameters compatibility."
                : kw === "$ref" || kw === "$defs" || kw === "definitions"
                  ? "Inline referenced sub-schemas for FunctionDeclaration.parameters compatibility, or send parametersJsonSchema."
                  : `Remove or rewrite "${kw}" for FunctionDeclaration.parameters compatibility, or send parametersJsonSchema.`;
          addUnique({
            tool: tool.name,
            rule: `gemini.unsupported-${kw}`,
            severity: legacyParamsSeverity,
            message: `Keyword "${kw}" is rejected by Gemini FunctionDeclaration.parameters (OpenAPI 3.0 subset); accepted by parametersJsonSchema.`,
            path: `${schemaPath}.${kw}`,
            fix,
          });
        }
      }
      for (const kw of GEMINI_WARN_KEYWORDS) {
        if (obj[kw] !== undefined) {
          addUnique({
            tool: tool.name,
            rule: `gemini.warn-${kw}`,
            severity: legacyParamsWarning,
            message: `Keyword "${kw}" is rejected by Gemini OpenAPI parameters unless clients strip it or use parametersJsonSchema.`,
            path: `${schemaPath}.${kw}`,
          });
        }
      }
      if (obj.anyOf !== undefined && schemaPath !== "$") {
        addUnique({
          tool: tool.name,
          rule: "gemini.anyOf",
          severity: legacyParamsWarning,
          message: 'Nested "anyOf" can fail on Gemini OpenAPI 3.0 endpoints depending on client translation.',
          path: `${schemaPath}.anyOf`,
        });
      }
      if (obj.type === "array" && (!obj.items || typeof obj.items !== "object")) {
        addUnique({
          tool: tool.name,
          rule: "gemini.array-items",
          severity: "fail",
          message: 'Array schema is missing required "items" definition.',
          path: schemaPath,
        });
      }
    }
  });

  return issues;
}

export function runSchemaChecks(
  tools: McpTool[],
  options: { geminiMode?: GeminiSchemaMode } = {},
): {
  providers: Record<ProviderId, ProviderCompatibility>;
  checks: CheckResult[];
} {
  const geminiMode: GeminiSchemaMode = options.geminiMode ?? "json-schema";
  const providerIds: ProviderId[] = ["openai", "anthropic", "gemini", "cursor"];
  const providers = {} as Record<ProviderId, ProviderCompatibility>;
  const checks: CheckResult[] = [];

  for (const provider of providerIds) {
    const allIssues: ProviderIssue[] = [];
    const notes: ProviderNote[] = [];
    let compatibleTools = 0;

    for (const tool of tools) {
      const toolIssues = checkToolForProvider(tool, provider, geminiMode);
      for (const { severity, ...finding } of toolIssues) {
        if (severity === "note") notes.push(finding);
        else allIssues.push({ ...finding, severity });
      }
      if (!toolIssues.some((i) => i.severity === "fail")) {
        compatibleTools += 1;
      }
    }

    if (provider === "cursor" && tools.length > CURSOR_TOOL_CAP) {
      allIssues.push({
        tool: "(server)",
        rule: "cursor.tool-count-cap",
        severity: "warn",
        message: `Server exposes ${tools.length} tools, exceeding Cursor's ${CURSOR_TOOL_CAP}-tool active budget.`,
      });
    }

    const errors = allIssues.filter((i) => i.severity === "fail").length;
    const warnings = allIssues.filter((i) => i.severity === "warn").length;
    const compatible = errors === 0;

    providers[provider] = {
      provider,
      compatible,
      compatibleTools,
      totalTools: tools.length,
      errors,
      warnings,
      issues: allIssues,
      ...(notes.length > 0 ? { notes } : {}),
    };

    const label =
      provider === "openai"
        ? "OpenAI"
        : provider === "anthropic"
          ? "Anthropic (Claude)"
          : provider === "gemini"
            ? "Google Gemini"
            : "Cursor";

    const orderedIssues = [
      ...allIssues.filter((i) => i.severity === "fail"),
      ...allIssues.filter((i) => i.severity === "warn"),
    ];

    checks.push({
      id: `schema.compat-${provider}`,
      category: "schema",
      title: `${label} tool schema compatibility`,
      status: tools.length === 0 ? "skip" : errors > 0 ? "fail" : warnings > 0 ? "warn" : "pass",
      summary:
        tools.length === 0
          ? "No tools exposed to check."
          : errors === 0 && warnings === 0
            ? `All ${tools.length}/${tools.length} tool(s) compatible with ${label}.${notes.length > 0 ? ` ${notes.length} unscored note(s).` : ""}`
            : `${compatibleTools}/${tools.length} tool(s) compatible with ${label} (${errors} error(s), ${warnings} warning(s)).`,
      details: orderedIssues
        .slice(0, 8)
        .map((i) => `[${i.severity}] ${i.tool}${i.path ? ` (${i.path})` : ""}: ${i.message}`),
      ...(notes.length > 0
        ? { notes: notes.slice(0, 8).map((n) => `${n.tool}${n.path ? ` (${n.path})` : ""}: ${n.message}`) }
        : {}),
    });
  }

  // Static MCP 2025-06-18 outputSchema validation (silent/pass when omitted).
  const outputSchemaIssues: string[] = [];
  let declaredOutputSchemas = 0;
  for (const tool of tools) {
    const out: unknown = tool.outputSchema;
    if (out === undefined) continue;
    declaredOutputSchemas += 1;
    if (!out || typeof out !== "object" || Array.isArray(out)) {
      outputSchemaIssues.push(`${tool.name}: outputSchema must be a JSON Schema object.`);
      continue;
    }
    const obj = out as Record<string, unknown>;
    if (obj.type !== "object") {
      outputSchemaIssues.push(
        `${tool.name}: outputSchema.type must be "object" (got ${JSON.stringify(obj.type)}).`,
      );
    }
    if (
      obj.properties !== undefined &&
      (!obj.properties || typeof obj.properties !== "object" || Array.isArray(obj.properties))
    ) {
      outputSchemaIssues.push(`${tool.name}: outputSchema.properties must be an object when present.`);
    }
    if (
      obj.required !== undefined &&
      (!Array.isArray(obj.required) || !obj.required.every((item) => typeof item === "string"))
    ) {
      outputSchemaIssues.push(`${tool.name}: outputSchema.required must be an array of strings.`);
    }
  }
  checks.push({
    id: "schema.output-schema",
    category: "schema",
    title: "MCP outputSchema is an object schema",
    status: tools.length === 0 ? "skip" : outputSchemaIssues.length > 0 ? "fail" : "pass",
    summary:
      tools.length === 0
        ? "No tools exposed to check."
        : declaredOutputSchemas === 0
          ? "No tools declare outputSchema (optional in MCP 2025-03-26)."
          : outputSchemaIssues.length === 0
            ? `All ${declaredOutputSchemas} declared outputSchema definition(s) are valid object schemas.`
            : `${outputSchemaIssues.length} invalid outputSchema definition(s) across ${declaredOutputSchemas} declared tool(s).`,
    details: outputSchemaIssues.slice(0, 8),
  });

  // Static MCP tool annotation type validation (pass when omitted or well-typed).
  const annotationTypeIssues: string[] = [];
  const BOOLEAN_ANNOTATION_KEYS = [
    "readOnlyHint",
    "destructiveHint",
    "idempotentHint",
    "openWorldHint",
  ] as const;
  let declaredAnnotations = 0;
  for (const tool of tools) {
    const ann: unknown = tool.annotations;
    if (ann === undefined) continue;
    declaredAnnotations += 1;
    if (!ann || typeof ann !== "object" || Array.isArray(ann)) {
      annotationTypeIssues.push(
        `${tool.name}: annotations must be an object (got ${Array.isArray(ann) ? "array" : typeof ann}).`,
      );
      continue;
    }
    const obj = ann as Record<string, unknown>;
    if (obj.title !== undefined && typeof obj.title !== "string") {
      annotationTypeIssues.push(
        `${tool.name}: annotations.title must be a string (got ${typeof obj.title}).`,
      );
    }
    for (const key of BOOLEAN_ANNOTATION_KEYS) {
      if (obj[key] !== undefined && typeof obj[key] !== "boolean") {
        annotationTypeIssues.push(
          `${tool.name}: annotations.${key} must be a boolean (got ${obj[key] === null ? "null" : typeof obj[key]}).`,
        );
      }
    }
  }
  checks.push({
    id: "schema.annotation-types",
    category: "schema",
    title: "MCP tool annotation types",
    status: tools.length === 0 ? "skip" : annotationTypeIssues.length > 0 ? "fail" : "pass",
    summary:
      tools.length === 0
        ? "No tools exposed to check."
        : declaredAnnotations === 0
          ? "No tool annotation objects declared."
          : annotationTypeIssues.length === 0
            ? `All ${declaredAnnotations} declared tool annotation object(s) use valid MCP types.`
            : `${annotationTypeIssues.length} invalid tool annotation type error(s).`,
    details: annotationTypeIssues.slice(0, 8),
  });

  return { providers, checks };
}
