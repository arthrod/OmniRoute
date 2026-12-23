import test from "node:test";
import assert from "node:assert/strict";

import {
  commandCodeSessionId,
  providerConversationParams,
} from "../../open-sse/executors/commandCode/sessionId.ts";

const V4_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CLIENT_UUID = "3F2504E0-4F89-41D3-9A0C-0305E82C3301";

function idFor(body: unknown, clientHeaders?: Record<string, string>, tenantKey = "conn-a") {
  return commandCodeSessionId({
    body,
    params: providerConversationParams(body),
    clientHeaders,
    tenantKey,
  });
}

test("providerConversationParams reads a Chat body", () => {
  const user = { role: "user", content: "Fix the test." };
  const system = { role: "system", content: "You are a coding agent." };
  assert.deepEqual(providerConversationParams({ messages: [system, user] }), {
    system: "You are a coding agent.",
    messages: [system, user],
  });
});

test("providerConversationParams reads the top-level system of a Messages body", () => {
  const user = { role: "user", content: "Fix the test." };
  assert.equal(
    providerConversationParams({ system: "Be brief.", messages: [user] }).system,
    "Be brief."
  );
  assert.equal(
    providerConversationParams({
      system: [
        { type: "text", text: "Be brief." },
        { type: "image", source: {} },
        null,
        { type: "text", text: "Be kind." },
      ],
      messages: [user],
    }).system,
    "Be brief.\nBe kind."
  );
});

test("providerConversationParams reads both input forms of a Responses body", () => {
  assert.deepEqual(providerConversationParams({ instructions: "Be brief.", input: "Hi" }), {
    system: "Be brief.",
    messages: [{ role: "user", content: "Hi" }],
  });
  assert.deepEqual(
    providerConversationParams({
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "Be kind." }] },
        { type: "message", role: "user", content: "Hi" },
      ],
    }),
    {
      system: "Be kind.",
      messages: [
        { role: "developer", content: "Be kind." },
        { role: "user", content: "Hi" },
      ],
    }
  );
});

test("providerConversationParams finds nothing to key on in an unusable body", () => {
  for (const body of [undefined, null, "text", [], {}, { input: 7 }, { messages: "text" }]) {
    assert.deepEqual(providerConversationParams(body), { messages: [] });
  }
});

test("a cache_control marker that moves between turns does not change the id", () => {
  // Claude-format clients mark the newest turns, so the first user turn carries the
  // marker on the opening request and loses it once later turns are appended.
  const opening = (marker: Record<string, unknown>) => ({
    role: "user",
    content: [{ type: "text", text: "Fix the test.", ...marker }],
  });
  const first = idFor({ messages: [opening({ cache_control: { type: "ephemeral" } })] });
  const second = idFor({
    messages: [
      opening({}),
      { role: "assistant", content: "Done." },
      { role: "user", content: "Thanks." },
    ],
  });
  assert.equal(second, first);
});

test("the same opening text has one id as a string and as text blocks", () => {
  // Some clients send the opening as a string and replay it later as blocks, or the reverse.
  const text = "Fix the test.";
  const expected = idFor({ messages: [{ role: "user", content: text }] });
  const marked = { type: "text", text, cache_control: { type: "ephemeral" } };
  assert.equal(idFor({ messages: [{ role: "user", content: [marked] }] }), expected);
  assert.equal(idFor({ input: text }), expected);
  const item = { type: "message", role: "user", content: [{ type: "input_text", text }] };
  assert.equal(idFor({ input: [item] }), expected);
});

test("text beside an image keeps its parts, so the image still counts", () => {
  const withImage = (url: string, marker: Record<string, unknown> = {}) => ({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Describe this." },
          { type: "image_url", image_url: { url }, ...marker },
        ],
      },
    ],
  });
  const a = idFor(withImage("https://a.test/1.png"));
  assert.notEqual(idFor(withImage("https://a.test/2.png")), a);
  const marker = { cache_control: { type: "ephemeral" } };
  assert.equal(idFor(withImage("https://a.test/1.png", marker)), a, "the marker never counts");
  assert.notEqual(idFor({ messages: [{ role: "user", content: "Describe this." }] }), a);
});

test("a system message added after the first user turn does not change the id", () => {
  for (const role of ["system", "developer"]) {
    const opening = [
      { role, content: "Be brief." },
      { role: "user", content: "Fix the test." },
    ];
    const later = [...opening, { role, content: "Reminder: 2 files changed." }];
    assert.equal(idFor({ messages: later }), idFor({ messages: opening }), `Chat ${role}`);
    assert.equal(idFor({ input: later }), idFor({ input: opening }), `Responses ${role}`);
  }
});

test("an image-only opening still separates two conversations", () => {
  const image = (url: string) => ({
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
  });
  assert.notEqual(idFor(image("https://a.test/1.png")), idFor(image("https://a.test/2.png")));
});

test("a client CommandCode-Session-Id UUID is kept, under any header casing", () => {
  const body = { messages: [{ role: "user", content: "Hi" }] };
  for (const name of ["CommandCode-Session-Id", "commandcode-session-id"]) {
    assert.equal(idFor(body, { [name]: ` ${CLIENT_UUID} ` }), CLIENT_UUID.toLowerCase());
  }
});

test("a non-UUID client CommandCode-Session-Id becomes one stable UUID per value", () => {
  const headers = { "CommandCode-Session-Id": "my-session-42" };
  const a = idFor({ messages: [{ role: "user", content: "Hi" }] }, headers);
  const b = idFor({ messages: [{ role: "user", content: "Another opening" }] }, headers);
  assert.match(a, V4_UUID_RE);
  assert.equal(b, a);
  assert.notEqual(idFor({}, { "CommandCode-Session-Id": "my-session-43" }), a);
  assert.notEqual(idFor({}, headers, "conn-b"), a, "two connections never share a hashed id");
});

test("an unusable client CommandCode-Session-Id falls back to the conversation", () => {
  const body = { messages: [{ role: "user", content: "Hi" }] };
  const expected = idFor(body);
  const values = ["", "   ", "x".repeat(257), "a\u0000b", "a\nb", "null", "undefined"];
  for (const value of values) {
    assert.equal(idFor(body, { "CommandCode-Session-Id": value }), expected, JSON.stringify(value));
  }
});

test("the id is always a valid header value, even with nothing to key on", () => {
  const bodies = [
    undefined,
    {},
    { messages: [] },
    { messages: [{ role: "user", content: "Olá, 世界 🌍" }] },
    { messages: [], session_id: "sessão-世界" },
    { messages: [], prompt_cache_key: "k".repeat(256) },
  ];
  for (const body of bodies) assert.match(idFor(body), V4_UUID_RE);
});
