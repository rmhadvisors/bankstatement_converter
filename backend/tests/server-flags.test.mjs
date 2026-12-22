import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const backendDir = fileURLToPath(new URL("..", import.meta.url));

async function startServer(t, env) {
  const server = spawn(process.execPath, ["src/server.js"], { cwd: backendDir, env: { ...process.env, PORT: "0", ...env } });
  t.after(() => server.kill());
  return new Promise((resolve, reject) => {
    server.stdout.on("data", (chunk) => {
      const match = String(chunk).match(/listening on http:\/\/0\.0\.0\.0:(\d+)/);
      if (match) resolve(`http://127.0.0.1:${match[1]}`);
    });
    server.once("exit", (code) => reject(new Error(`server exited early (${code})`)));
  });
}

// INVOICE_ENABLED is set to "" and not left out: a developer's .env may turn it off.
test("invoice and fuel-register routes are on by default and off with INVOICE_ENABLED=false", async (t) => {
  const [off, on] = await Promise.all([startServer(t, { INVOICE_ENABLED: "false" }), startServer(t, { INVOICE_ENABLED: "" })]);
  for (const path of ["/api/invoice/config", "/api/fuel-register/config"]) {
    assert.equal((await fetch(off + path)).status, 404, path);
    assert.equal((await fetch(on + path)).status, 200, path);
  }
  for (const path of ["/api/invoice/convert", "/api/invoice/export", "/api/fuel-register/convert", "/api/fuel-register/export"]) {
    assert.equal((await fetch(off + path, { method: "POST" })).status, 404, path);
  }
  assert.equal((await (await fetch(`${on}/api/health`)).json()).invoiceEnabled, true);
  const health = await (await fetch(`${off}/api/health`)).json();
  assert.deepEqual(health, { status: "ok", commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: backendDir, encoding: "utf8" }).trim(), invoiceEnabled: false });
});
