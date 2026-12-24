import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Measured against Command Code on 2026-12-24, both answered with an opaque
// 400 "The provider rejected this request (type: invalid_request_error)":
//  - DeepSeek v4.1 with `strict: true` on a schema that has optional properties;
//  - stealth/glyph-cluster:free with a forced `tool_choice` ("required" or named).

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cc-tool-compat-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { getExecutor } = await import("../../open-sse/executors/index.ts");
const core = await import("../../src/lib/db/core.ts");

const originalFetch = globalThis.fetch;

type SentTool = { function: { name: string; strict?: boolean; parameters: unknown } };
type SentBody = { tools: SentTool[]; tool_choice?: unknown };

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

const OPTIONAL_SCHEMA = {
  type: "object",
  properties: { relevant: { type: "boolean" }, reason: { type: "string" } },
  required: ["relevant"],
};
const STRICT_SCHEMA = { ...OPTIONAL_SCHEMA, required: ["relevant", "reason"] };

function tool(parameters: unknown, strict?: boolean) {
  return {
    type: "function",
    function: { name: "final_result", parameters, ...(strict === undefined ? {} : { strict }) },
  };
}

async function send(model: string, body: Record<string, unknown>): Promise<SentBody> {
  const sent: SentBody[] = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit = {}) => {
    sent.push(JSON.parse(String(init.body)) as SentBody);
    return new Response(JSON.stringify({ choices: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  const executor = await getExecutor("command-code");
  await executor.execute({
    model,
    stream: false,
    credentials: { apiKey: "cc_test_key" },
    body: { messages: [{ role: "user", content: "Hi" }], ...body },
  });
  assert.equal(sent.length, 1);
  return sent[0];
}

const DEEPSEEK = "deepseek/deepseek-v4.1-flash";
const GLYPH = "stealth/glyph-cluster:free";

test("strict is dropped when the schema has optional properties", async () => {
  const tools = [tool(OPTIONAL_SCHEMA, true)];
  const body = await send(DEEPSEEK, { tools, tool_choice: "required" });
  assert.ok(!("strict" in body.tools[0].function));
  assert.deepEqual(body.tools[0].function.parameters, OPTIONAL_SCHEMA);
  assert.equal(body.tool_choice, "required");
  assert.equal(tools[0].function.strict, true, "the caller's body must not be mutated");
});

test("strict is dropped when only a nested object has optional properties", async () => {
  const nested = {
    type: "object",
    properties: { notes: { type: "array", items: OPTIONAL_SCHEMA } },
    required: ["notes"],
  };
  const body = await send(DEEPSEEK, { tools: [tool(nested, true)] });
  assert.ok(!("strict" in body.tools[0].function));
});

test("strict is kept on a conforming schema, and strict:false is untouched", async () => {
  const body = await send(DEEPSEEK, {
    tools: [tool(STRICT_SCHEMA, true), tool(OPTIONAL_SCHEMA, false)],
  });
  assert.equal(body.tools[0].function.strict, true);
  assert.equal(body.tools[1].function.strict, false);
});

test("a property that happens to be named 'properties' is not read as a schema", async () => {
  const schema = {
    type: "object",
    properties: { properties: { type: "string" } },
    required: ["properties"],
  };
  const body = await send(DEEPSEEK, { tools: [tool(schema, true)] });
  assert.equal(body.tools[0].function.strict, true);
});

test("glyph-cluster gets auto instead of a forced tool_choice", async () => {
  const tools = [tool(OPTIONAL_SCHEMA)];
  const named = { type: "function", function: { name: "final_result" } };
  assert.equal((await send(GLYPH, { tools, tool_choice: "required" })).tool_choice, "auto");
  assert.equal((await send(GLYPH, { tools, tool_choice: named })).tool_choice, "auto");
  assert.equal((await send(GLYPH, { tools, tool_choice: "none" })).tool_choice, "none");
});

test("other models keep the forced tool_choice", async () => {
  const body = await send("zai-org/GLM-5.3", {
    tools: [tool(OPTIONAL_SCHEMA)],
    tool_choice: "required",
  });
  assert.equal(body.tool_choice, "required");
});
