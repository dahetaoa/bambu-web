import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const here = dirname(fileURLToPath(import.meta.url));
let server;

after(() => {
  server?.child.kill("SIGKILL");
  if (server) rmSync(server.dir, { recursive: true, force: true });
});

async function start() {
  const dir = mkdtempSync(join(tmpdir(), "bambu-mcp-"));
  writeFileSync(join(dir, "printers.json"), JSON.stringify({ printers: [{ id: "p1s", name: "Test P1S", host: "127.0.0.2", accessCode: "12345678", serialNumber: "01P00C000000000", model: "P1S" }] }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["--no-warnings", join(here, "../dist/index.js")], {
    env: { PATH: process.env.PATH, MOCK: "1", PORT: String(port), HOST: "127.0.0.1", BAMBU_WEB_DATA_DIR: dir, NODE_ENV: "production", BAMBU_STUDIO_CLI: "/nonexistent", BAMBU_ADMIN_PASSWORD: "mcp-test-pw" },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  // MOCK status arrives on the first tick
  await new Promise((r) => setTimeout(r, 300));
  return { base, child, dir };
}

test("MCP endpoint: admin password as Bearer, tools share the web services, uploads go through one-time links", async () => {
  server = await start();
  const { base } = server;
  const json = { "content-type": "application/json" };
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ password: "mcp-test-pw" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];

  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  const mcpHeaders = { ...json, accept: "application/json, text/event-stream" };
  const anon = await fetch(`${base}/mcp`, { method: "POST", headers: mcpHeaders, body: init });
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get("www-authenticate"), /^Bearer/);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { ...mcpHeaders, cookie }, body: init })).status, 401, "browser cookies are not accepted on /mcp");

  const token = "mcp-test-pw";
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { ...mcpHeaders, authorization: "Bearer wrong" }, body: init })).status, 401);
  assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status, 405, "stateless server: GET is not offered");

  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  assert.match(client.getInstructions(), /request_upload/);
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["list_printers", "get_status", "get_camera_snapshot", "stop_print", "send_gcode", "request_upload", "inspect_model", "slice_model", "get_slice_job", "plan_print", "start_print", "print_sd_file", "list_sd_files", "get_download", "list_history"]) {
    assert.ok(names.includes(n), `tool ${n}`);
  }
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { err: !!r.isError, text: r.content.map((c) => c.text ?? "").join("\n") };
  };

  assert.match((await call("list_printers")).text, /^p1s — Test P1S/);
  const status = await call("get_status", { printer: "test p1s" });
  assert.ok(!status.err && status.text.includes("tray "), status.text);
  const unknown = await call("get_status", { printer: "nope" });
  assert.ok(unknown.err && unknown.text.includes("p1s"));
  assert.ok((await call("send_gcode", { gcode: "G28\nM502" })).err, "blocked G-code on any line");
  assert.ok((await call("set_temperature", { target: "bed", temperature: 121 })).err);
  assert.ok(!(await call("set_light", { on: true })).err);

  // Upload: link from the tool, bytes over plain HTTP, single use.
  const up = await call("request_upload", { filename: "part.stl" });
  const url = up.text.match(/(http:\/\/\S+\/api\/transfer\/\S+)/)[1];
  const body = new FormData();
  body.append("file", new Blob(["solid part\nendsolid part\n"]), "part.stl");
  const res = await fetch(url, { method: "POST", body });
  assert.equal(res.status, 201);
  const { modelId } = await res.json();
  assert.equal((await fetch(url, { method: "POST", body })).status, 410);
  assert.ok((await call("request_upload", { filename: "part.step" })).err, "unsupported formats are refused up front");
  assert.match((await call("inspect_model", { model_id: modelId })).text, /网格模型/);
  assert.match((await call("list_models", { query: "part" })).text, new RegExp(modelId));
  // The upload is a normal library model for the web UI too.
  assert.ok((await (await fetch(`${base}/api/models`, { headers: { cookie } })).json()).some((m) => m.id === modelId));

  // With or without a slicer installed this is a proper tool result (queued job or a clear error), never a protocol failure.
  const sl = await call("slice_model", { model_id: modelId, machine: "Bambu Lab P1S 0.4 nozzle", process: "0.20mm Standard @BBL X1C", wait_seconds: 0 });
  assert.ok(sl.err ? sl.text.includes("切片") : /切片 [0-9a-f-]{36} — (queued|running|done|failed)/.test(sl.text), sl.text);

  const dl = await call("get_download", { kind: "model", id: modelId });
  const dlUrl = dl.text.match(/(http:\/\/\S+\/api\/transfer\/\S+)/)[1];
  const file = await fetch(dlUrl);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-disposition"), /attachment/);
  assert.equal(await file.text(), "solid part\nendsolid part\n");
  await client.close();
});
