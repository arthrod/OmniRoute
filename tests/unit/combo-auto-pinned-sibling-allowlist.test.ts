import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A combo may list one model twice: pinned to an account, and unpinned. The
// unpinned step is scored per connection under `<step>@<connection>`, a key no
// target has. The fallback lookup then took the first target with the same
// model, i.e. the pinned sibling, and paired its allowlist with another
// connection. Credential selection answered 403 without calling the provider.

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pinned-sibling-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const { scoreAutoTargets } = await import("../../open-sse/services/combo/autoStrategy.ts");
const { DEFAULT_WEIGHTS } = await import("../../open-sse/services/autoCombo/scoring.ts");
const core = await import("../../src/lib/db/core.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

type Targets = Parameters<typeof scoreAutoTargets>[0];
type Candidates = Parameters<typeof scoreAutoTargets>[1];

const modelStr = "command-code/reflection/beam-contributor:free";
const base = { kind: "model", modelStr, provider: "command-code", providerId: "command-code" };
const pinned = {
  ...base,
  stepId: "pinned",
  executionKey: "pinned",
  connectionId: "conn-main",
  allowedConnectionIds: ["conn-main"],
  weight: 16,
  label: "main",
};
const unpinned = {
  ...base,
  stepId: "unpinned",
  executionKey: "unpinned",
  connectionId: null,
  weight: 0,
  label: null,
};

function candidate(stepId: string, executionKey: string, connectionId: string) {
  return {
    stepId,
    executionKey,
    modelStr,
    connectionId,
    provider: "command-code",
    model: "reflection/beam-contributor:free",
    quotaRemaining: 100,
    quotaTotal: 100,
    circuitBreakerState: "CLOSED",
    costPer1MTokens: 0,
    p95LatencyMs: 1000,
    latencyStdDev: 10,
    errorRate: 0,
  };
}

function score(targets: unknown[], candidates: unknown[]) {
  return scoreAutoTargets(
    targets as Targets,
    candidates as Candidates,
    "coding",
    DEFAULT_WEIGHTS
  ).map((entry) => entry.target);
}

test("an unpinned step does not inherit a pinned sibling's allowlist", () => {
  const [target] = score(
    [pinned, unpinned],
    [candidate("unpinned", "unpinned@conn-other", "conn-other")]
  );
  assert.equal(target.connectionId, "conn-other");
  assert.equal(target.allowedConnectionIds, undefined);
  assert.equal(target.label, null);
});

test("the pinned step keeps its own pin and allowlist", () => {
  const [target] = score([unpinned, pinned], [candidate("pinned", "pinned", "conn-main")]);
  assert.equal(target.connectionId, "conn-main");
  assert.deepEqual(target.allowedConnectionIds, ["conn-main"]);
});

test("a candidate with no matching step still resolves by provider and model", () => {
  const [target] = score([unpinned], [candidate("other", "other@conn-x", "conn-x")]);
  assert.equal(target.connectionId, "conn-x");
});
