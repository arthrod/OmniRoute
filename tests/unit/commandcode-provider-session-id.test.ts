import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-commandcode-provider-sid-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { CommandCodeExecutor } = await import("../../open-sse/executors/commandCode.ts");
const { validateCommandCodeProvider } =
  await import("../../src/lib/providers/validation/openaiFormat.ts");
const core = await import("../../src/lib/db/core.ts");

// From 2026-12-23 23:59 UTC Command Code answers 400 session_id_required to
// /provider/v1 calls without this header: 1 to 256 printable ASCII characters,
// one value per conversation, and never the text "null" or "undefined".
// https://commandcode.ai/docs/troubleshooting/errors/session_id_required
const HEADER = "commandcode-session-id";
const V4_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CLIENT_UUID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const CHAT_MODEL = "deepseek/deepseek-v4-flash";
const CLAUDE_MODEL = "claude-sonnet-4-6";

const originalFetch = globalThis.fetch;

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
type RunOptions = {
  model?: string;
  credentials?: Record<string, unknown>;
  clientHeaders?: Record<string, string>;
  upstreamExtraHeaders?: Record<string, string>;
  respond?: (call: Call, index: number) => Response;
};

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function captureFetch(respond: NonNullable<RunOptions["respond"]>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      headers: { ...(init.headers as Record<string, string>) },
      body: JSON.parse(String(init.body)),
    };
    calls.push(call);
    return respond(call, calls.length - 1);
  };
  return calls;
}

async function run(body: Record<string, unknown>, options: RunOptions = {}): Promise<Call[]> {
  const calls = captureFetch(
    options.respond ?? (() => new Response(JSON.stringify({ id: "x" }), { status: 200 }))
  );
  await new CommandCodeExecutor().execute({
    model: options.model ?? CHAT_MODEL,
    stream: false,
    credentials: options.credentials ?? { apiKey: "cc_key_a", connectionId: "conn-a" },
    clientHeaders: options.clientHeaders,
    upstreamExtraHeaders: options.upstreamExtraHeaders,
    body,
  });
  return calls;
}

/** The one session header of a call; fails when it is missing or sent twice. */
function sessionOf(call: Call): string {
  const names = Object.keys(call.headers).filter((name) => name.toLowerCase() === HEADER);
  assert.equal(names.length, 1, `expected one session header on ${call.url}`);
  return call.headers[names[0]];
}

const SHAPES = [
  {
    name: "Chat",
    path: "/provider/v1/chat/completions",
    model: CHAT_MODEL,
    body: (first: string, later: string[] = []) => ({
      messages: [
        { role: "system", content: "You are a coding agent." },
        { role: "user", content: first },
        ...later.map((content, i) => ({ role: i % 2 ? "user" : "assistant", content })),
      ],
    }),
  },
  {
    name: "Messages",
    path: "/provider/v1/messages",
    model: CLAUDE_MODEL,
    body: (first: string, later: string[] = []) => ({
      system: [{ type: "text", text: "You are a coding agent." }],
      messages: [
        { role: "user", content: [{ type: "text", text: first }] },
        ...later.map((content, i) => ({ role: i % 2 ? "user" : "assistant", content })),
      ],
    }),
  },
  {
    name: "Responses",
    path: "/provider/v1/responses",
    model: CHAT_MODEL,
    body: (first: string, later: string[] = []) => ({
      instructions: "You are a coding agent.",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: first }] },
        ...later.map((content, i) => ({
          type: "message",
          role: i % 2 ? "user" : "assistant",
          content,
        })),
      ],
    }),
  },
];

for (const shape of SHAPES) {
  test(`${shape.name} request carries one valid CommandCode-Session-Id`, async () => {
    const [call] = await run(shape.body("Fix the test."), { model: shape.model });
    assert.ok(call.url.endsWith(shape.path), call.url);
    assert.match(sessionOf(call), V4_UUID_RE);
  });

  test(`${shape.name} request keeps the id across turns and changes it per conversation`, async () => {
    const options = { model: shape.model };
    const [first] = await run(shape.body("Fix the test."), options);
    const [later] = await run(shape.body("Fix the test.", ["On it.", "Any update?"]), options);
    const [other] = await run(shape.body("Write a changelog entry."), options);
    assert.equal(sessionOf(later), sessionOf(first));
    assert.notEqual(sessionOf(other), sessionOf(first));
  });
}

test("two connections with the same opening get different ids", async () => {
  const body = SHAPES[0].body("Fix the test.");
  const [a] = await run(body, { credentials: { apiKey: "k1", connectionId: "conn-a" } });
  const [b] = await run(body, { credentials: { apiKey: "k2", connectionId: "conn-b" } });
  const [noConnection] = await run(body, { credentials: { accessToken: "k3" } });
  const ids = new Set([a, b, noConnection].map(sessionOf));
  assert.equal(ids.size, 3);
});

test("a client-supplied CommandCode-Session-Id is reused", async () => {
  const clientHeaders = { "commandcode-session-id": CLIENT_UUID };
  const [call] = await run(SHAPES[0].body("Fix the test."), { clientHeaders });
  assert.equal(sessionOf(call), CLIENT_UUID);
});

test("an operator-configured header replaces the derived id instead of duplicating it", async () => {
  const [call] = await run(SHAPES[0].body("Fix the test."), {
    upstreamExtraHeaders: { "commandcode-session-id": "operator-session", "X-Other": "1" },
  });
  assert.equal(sessionOf(call), "operator-session");
  assert.equal(call.headers["X-Other"], "1");
});

test("unrelated extra headers leave the derived id in place", async () => {
  const body = SHAPES[0].body("Fix the test.");
  const [plain] = await run(body);
  const [extra] = await run(body, { upstreamExtraHeaders: { "X-Other": "1" } });
  assert.equal(sessionOf(extra), sessionOf(plain));
});

test("a recovery retry repeats the id of the first attempt", async () => {
  const calls = await run(
    { ...SHAPES[0].body("Fix the test."), reasoning_effort: "xhigh" },
    {
      respond: (_call, index) =>
        index === 0
          ? new Response(
              JSON.stringify({
                error: {
                  message:
                    "Invalid value: 'xhigh'. Supported values are: 'low', 'medium', and 'high'.",
                  param: "reasoning_effort",
                },
              }),
              { status: 400 }
            )
          : new Response("{}", { status: 200 }),
    }
  );
  assert.equal(calls.length, 2, "expected one recovery retry");
  assert.equal(sessionOf(calls[1]), sessionOf(calls[0]));
});

test("the API-key probe sends a session id, so a 400 still means the key was read", async () => {
  const calls = captureFetch(() => new Response("{}", { status: 200 }));
  await validateCommandCodeProvider({ apiKey: "cc_key_a" });
  assert.ok(calls[0].url.endsWith("/provider/v1/chat/completions"), calls[0].url);
  assert.match(sessionOf(calls[0]), V4_UUID_RE);
});
