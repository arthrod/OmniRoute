import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Under heavy load the single Node event loop can take longer than the probe's
// fixed 4s per-host budget to answer /healthz. The probe then aborts a request
// that would have succeeded, tries the next host against the same busy server,
// and the container is marked unhealthy (Traefik/Coolify then drops it from
// routing). OMNIROUTE_HEALTHCHECK_TIMEOUT_MS lets the compose file widen the
// per-host budget; the default stays 4000ms.
const { resolveTimeoutMs } = (await import("../../scripts/dev/healthcheck.mjs")) as {
  resolveTimeoutMs: (value?: string) => number;
};

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../scripts/dev/healthcheck.mjs"
);

test("resolveTimeoutMs keeps the 4000ms default when unset or invalid", () => {
  assert.equal(resolveTimeoutMs(undefined), 4000);
  assert.equal(resolveTimeoutMs(""), 4000);
  assert.equal(resolveTimeoutMs("   "), 4000);
  assert.equal(resolveTimeoutMs("abc"), 4000);
  assert.equal(resolveTimeoutMs("0"), 4000);
  assert.equal(resolveTimeoutMs("-5"), 4000);
  assert.equal(resolveTimeoutMs("Infinity"), 4000);
});

test("resolveTimeoutMs accepts a positive millisecond value", () => {
  assert.equal(resolveTimeoutMs("10000"), 10000);
  assert.equal(resolveTimeoutMs(" 8000 "), 8000);
  assert.equal(resolveTimeoutMs("2500.9"), 2500);
});

function startSlowServer(delayMs: number): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const timer = setTimeout(() => {
        res.writeHead(req.url === "/healthz" ? 200 : 404);
        res.end("ok\n");
      }, delayMs);
      res.on("close", () => clearTimeout(timer));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") resolve({ server, port: addr.port });
      else reject(new Error("no address"));
    });
  });
}

function runProbe(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("the probe passes a slow /healthz when OMNIROUTE_HEALTHCHECK_TIMEOUT_MS covers the delay", async () => {
  const { server, port } = await startSlowServer(4500);
  try {
    const { code, stderr } = await runProbe({
      PATH: process.env.PATH,
      PORT: String(port),
      OMNIROUTE_HEALTHCHECK_TIMEOUT_MS: "8000",
    });
    assert.equal(code, 0, `probe failed: ${stderr}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
