import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const servers = [];

/** Start the real server (MOCK printers) on a random port with its own data dir. */
async function startServer(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bambu-auth-"));
  writeFileSync(join(dir, "printers.json"), JSON.stringify({ printers: [{ id: "p1s", name: "Test P1S", host: "127.0.0.2", accessCode: "12345678", serialNumber: "01P00C000000000", model: "P1S" }] }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["--no-warnings", join(here, "../dist/index.js")], {
    env: { PATH: process.env.PATH, MOCK: "1", PORT: String(port), HOST: "127.0.0.1", BAMBU_WEB_DATA_DIR: dir, NODE_ENV: "production", BAMBU_STUDIO_CLI: "/nonexistent", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const s = { base, child, dir, log: () => log };
  servers.push(s);
  return s;
}

after(() => {
  for (const s of servers) {
    s.child.kill("SIGKILL");
    rmSync(s.dir, { recursive: true, force: true });
  }
});

const json = { "content-type": "application/json" };

function wsOpen(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("open", () => (ws.close(), resolve("open")));
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.on("error", () => resolve("error"));
  });
}

test("API, WebSocket and camera require a session cookie or the admin password as Bearer", async () => {
  const s = await startServer({ BAMBU_ADMIN_PASSWORD: "correct horse" });
  const health = await (await fetch(`${s.base}/api/health`)).json();
  assert.deepEqual(health, { ok: true }, "health must not leak printer details");

  const anon = await fetch(`${s.base}/api/printers`);
  assert.equal(anon.status, 401);
  assert.equal((await anon.json()).code, "UNAUTHENTICATED");
  const status = await (await fetch(`${s.base}/api/auth/status`)).json();
  assert.equal(status.configured, true);
  assert.equal(status.authenticated, false);
  assert.equal((await fetch(`${s.base}/api/printers/p1s/camera/stream`)).status, 401);
  assert.equal(await wsOpen(`${s.base.replace("http", "ws")}/ws`), 401);

  assert.equal((await fetch(`${s.base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ password: "wrong" }) })).status, 401);
  const login = await fetch(`${s.base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ password: "correct horse" }) });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie");
  assert.match(setCookie, /bw_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/, "plain HTTP: no Secure flag");
  const cookie = setCookie.split(";")[0];

  assert.equal((await fetch(`${s.base}/api/printers`, { headers: { cookie } })).status, 200);
  assert.equal(await wsOpen(`${s.base.replace("http", "ws")}/ws`, { cookie }), "open");
  assert.equal(await wsOpen(`${s.base.replace("http", "ws")}/ws`, { cookie, origin: "http://evil.example" }), 403);

  // CSRF: a cookie alone is not enough for writes.
  const formPost = await fetch(`${s.base}/api/printers/p1s/light`, { method: "POST", headers: { cookie, "content-type": "text/plain" }, body: '{"on":true}' });
  assert.equal(formPost.status, 403);
  const foreign = await fetch(`${s.base}/api/printers/p1s/light`, { method: "POST", headers: { cookie, ...json, origin: "http://evil.example" }, body: '{"on":true}' });
  assert.equal(foreign.status, 403);
  const own = await fetch(`${s.base}/api/printers/p1s/light`, { method: "POST", headers: { cookie, ...json, origin: s.base }, body: '{"on":true}' });
  assert.equal(own.status, 200);

  // The admin password doubles as the Bearer credential (MCP clients, scripts); no extra tokens.
  const bearer = { authorization: "Bearer correct horse" };
  assert.equal((await fetch(`${s.base}/api/printers`, { headers: bearer })).status, 200);
  assert.equal((await fetch(`${s.base}/api/printers`, { headers: bearer })).status, 200, "cached after the first scrypt check");
  assert.equal((await fetch(`${s.base}/api/printers/p1s/light`, { method: "POST", headers: { ...bearer, "content-type": "text/plain" }, body: '{"on":false}' })).status, 200, "Bearer writes need no CSRF header");
  assert.equal((await fetch(`${s.base}/api/printers/p1s/camera/stream`, { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await fetch(`${s.base}/api/auth/tokens`, { headers: { cookie } })).status, 404, "no token API any more");

  // Logout ends the session.
  assert.equal((await fetch(`${s.base}/api/auth/logout`, { method: "POST", headers: { cookie, ...json } })).status, 200);
  assert.equal((await fetch(`${s.base}/api/printers`, { headers: { cookie } })).status, 401);

  // Brute force: the 5th failure (the wrong Bearer above counted too) locks this IP, correct password included.
  let last;
  for (let i = 0; i < 4; i++) last = await fetch(`${s.base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ password: `nope${i}` }) });
  assert.equal(last.status, 401);
  const locked = await fetch(`${s.base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ password: "correct horse" }) });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
  assert.equal((await fetch(`${s.base}/api/printers`, { headers: bearer })).status, 200, "an already verified password keeps working");
  assert.equal((await fetch(`${s.base}/api/printers`, { headers: { authorization: "Bearer another-guess" } })).status, 401, "locked IP: new guesses are not even checked");
});

test("without an admin password the API stays locked; behind an HTTPS proxy cookies are Secure", async () => {
  const locked = await startServer();
  const r = await fetch(`${locked.base}/api/printers`);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).code, "AUTH_NOT_CONFIGURED");
  assert.equal((await (await fetch(`${locked.base}/api/auth/status`)).json()).configured, false);

  const proxied = await startServer({ BAMBU_ADMIN_PASSWORD: "pw-behind-proxy", BAMBU_TRUST_PROXY: "1" });
  const login = await fetch(`${proxied.base}/api/auth/login`, { method: "POST", headers: { ...json, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" }, body: JSON.stringify({ password: "pw-behind-proxy" }) });
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie"), /; Secure$/);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const sessions = await (await fetch(`${proxied.base}/api/auth/sessions`, { headers: { cookie, "x-forwarded-for": "203.0.113.9" } })).json();
  assert.equal(sessions[0].ip, "203.0.113.9", "client IP comes from X-Forwarded-For when the proxy is trusted");
});

test("BAMBU_AUTH=0 opens everything (LAN debugging)", async () => {
  const s = await startServer({ BAMBU_AUTH: "0" });
  assert.equal((await fetch(`${s.base}/api/printers`)).status, 200);
  assert.equal((await (await fetch(`${s.base}/api/auth/status`)).json()).enabled, false);
});
