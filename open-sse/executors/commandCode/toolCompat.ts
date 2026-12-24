/**
 * Tool controls that specific Command Code upstreams reject.
 *
 * Command Code reports both cases as the same opaque 400 ("The provider rejected
 * this request (type: invalid_request_error)"), so there is no error text to react
 * to: the request has to be shaped before it is sent. Measured 2026-12-24.
 */

type JsonRecord = Record<string, unknown>;

/** Rejects `strict: true` on a schema that has optional properties. */
const STRICT_NEEDS_ALL_REQUIRED = /^deepseek\//i;

/** Accepts `tool_choice` "auto"/"none", rejects "required" and a named function. */
const NO_FORCED_TOOL_CHOICE = /^stealth\/glyph-cluster(?::|$)/i;

const SCHEMA_MAP_KEYS = ["properties", "$defs", "definitions"] as const;
const SCHEMA_LIST_KEYS = ["anyOf", "oneOf", "allOf"] as const;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasOptionalProperties(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (isRecord(schema.properties)) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    if (Object.keys(schema.properties).some((name) => !required.has(name))) return true;
  }
  // Property names are caller data, so walk map values rather than every key.
  for (const key of SCHEMA_MAP_KEYS) {
    const map = schema[key];
    if (isRecord(map) && Object.values(map).some(hasOptionalProperties)) return true;
  }
  for (const key of SCHEMA_LIST_KEYS) {
    const list = schema[key];
    if (Array.isArray(list) && list.some(hasOptionalProperties)) return true;
  }
  return hasOptionalProperties(schema.items);
}

function dropUnsatisfiableStrict(tool: unknown): unknown {
  if (!isRecord(tool) || !isRecord(tool.function)) return tool;
  if (tool.function.strict !== true || !hasOptionalProperties(tool.function.parameters)) {
    return tool;
  }
  const { strict: _strict, ...fn } = tool.function;
  return { ...tool, function: fn };
}

/** Adjust a Chat body in place at the top level; nested caller objects are copied. */
export function applyCommandCodeToolCompat(model: string, body: JsonRecord): void {
  if (STRICT_NEEDS_ALL_REQUIRED.test(model) && Array.isArray(body.tools)) {
    body.tools = body.tools.map(dropUnsatisfiableStrict);
  }
  const forced = body.tool_choice === "required" || isRecord(body.tool_choice);
  if (forced && NO_FORCED_TOOL_CHOICE.test(model)) {
    body.tool_choice = "auto";
  }
}
