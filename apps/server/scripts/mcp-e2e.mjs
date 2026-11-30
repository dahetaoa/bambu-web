// End-to-end MCP run against a MOCK server with a real slicer (e.g. the Docker image with MOCK=1):
// upload via curl → inspect → slice → plan → print → SD card → download → history.
// Usage (from apps/server): node scripts/mcp-e2e.mjs <base-url> <admin-password>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execSync } from "node:child_process";
import { writeFileSync, statSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [base, password] = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), "mcp-e2e-"));
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${String(detail).replace(/\n/g, " ⏎ ").slice(0, 220)}` : ""}`);
};

/** Binary STL box with a random size so the upload is never a duplicate. */
function boxStl(file, sx, sy, sz) {
  const v = [[0,0,0],[sx,0,0],[sx,sy,0],[0,sy,0],[0,0,sz],[sx,0,sz],[sx,sy,sz],[0,sy,sz]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const buf = Buffer.alloc(84 + f.length * 50);
  buf.writeUInt32LE(f.length, 80);
  f.forEach((t, i) => {
    const o = 84 + i * 50;
    t.forEach((vi, k) => v[vi].forEach((c, d) => buf.writeFloatLE(c, o + 12 + k * 12 + d * 4)));
  });
  writeFileSync(file, buf);
}

const token = password; // one credential for everything: the admin password is the Bearer
const client = new Client({ name: "e2e", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  return { err: !!r.isError, text: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), content: r.content };
};

const { tools } = await client.listTools();
check("tool list", tools.length >= 30, `${tools.length}: ${tools.map((t) => t.name).join(",")}`);

// --- upload via the one-time curl command
const stl = join(work, "e2e_box.stl");
boxStl(stl, 20 + (Date.now() % 10000) / 1000, 15, 8); // unique size → never a duplicate upload
const up = await call("request_upload", { filename: "e2e_box.stl", local_path: stl });
const cmd = up.text.split("\n").find((l) => l.startsWith("curl "));
check("request_upload returns a curl command", !up.err && !!cmd, cmd);
const uploaded = JSON.parse(execSync(cmd, { encoding: "utf8" }));
check("curl upload creates a model", !!uploaded.modelId && uploaded.duplicate === false, JSON.stringify(uploaded));
let reuse = "";
try { execSync(cmd, { encoding: "utf8", stdio: "pipe" }); } catch (e) { reuse = String(e.stderr || e.message); }
check("upload link is single-use", /410/.test(reuse), reuse.trim());

const insp = await call("inspect_model", { model_id: uploaded.modelId });
check("inspect_model (mesh)", !insp.err && insp.text.includes("slice_model"), insp.text);
const lm = await call("list_models", { query: "e2e_box" });
check("list_models finds it", lm.text.includes(uploaded.modelId), lm.text);

// --- profiles + docs
const procs = await call("list_slicer_profiles", { category: "process", machine: "Bambu Lab P1S 0.4 nozzle", query: "0.20mm Standard" });
check("list_slicer_profiles (process for P1S)", !procs.err && procs.text.includes("0.20mm Standard @BBL X1C"), procs.text);
const fils = await call("list_slicer_profiles", { category: "filament", machine: "Bambu Lab P1S 0.4 nozzle", query: "PLA Basic" });
check("list_slicer_profiles (filament)", !fils.err && fils.text.includes("Bambu PLA Basic"), fils.text);
const docs = await call("slicer_setting_docs", { query: "rectilinear" });
check("slicer_setting_docs", docs.text.includes("zig-zag"), docs.text.slice(0, 120));

// --- slice (real BambuStudio CLI); 100% infill + GUI label triggers the auto-correction notes
const bad = await call("slice_model", { model_id: uploaded.modelId, wait_seconds: 5 });
check("mesh without profiles is rejected clearly", bad.err && /process|settings_template/.test(bad.text), bad.text);
const t0 = Date.now();
const sl = await call("slice_model", {
  model_id: uploaded.modelId,
  machine: "Bambu Lab P1S 0.4 nozzle",
  process: "0.20mm Standard @BBL X1C",
  filaments: ["Bambu PLA Basic @BBL X1C"],
  // MOCK AMS has white PLA in tray 2; the profile default is green — tell the slicer, like the web UI does.
  overrides: { sparse_infill_density: "100%", sparse_infill_pattern: "rectilinear", filament_colour: "#FFFFFF" },
  bed_type: "Textured PEI Plate",
  wait_seconds: 110,
});
const sliceId = sl.text.match(/切片 ([0-9a-f-]{36})/)?.[1];
check(`slice_model completes (${Math.round((Date.now() - t0) / 1000)}s)`, !sl.err && sl.text.includes("— done") && !!sliceId, sl.text);
check("slice result carries auto-correction notes", /zig-zag/.test(sl.text), sl.text.match(/切片提示[\s\S]*/)?.[0]);
const job = await call("get_slice_job", { slice_id: sliceId });
check("get_slice_job", job.text.includes("板 1"), job.text);
const recent = await call("get_slice_job", {});
check("get_slice_job lists recent (source mcp)", recent.text.includes(sliceId) && recent.text.includes("mcp"), recent.text.split("\n")[0]);
const inspSlice = await call("inspect_model", { slice_id: sliceId });
check("inspect_model (slice) shows MD5 + objects", /MD5 [0-9A-Fa-f]{32}/.test(inspSlice.text) && inspSlice.text.includes("id "), inspSlice.text);

// --- plan / print (MOCK printer is mid-print: expect a clean refusal first)
const plan = await call("plan_print", { slice_id: sliceId });
check("plan_print maps PLA to an AMS tray", !plan.err && /ams_mapping \[\d+\]/.test(plan.text), plan.text);
const busy = await call("start_print", { slice_id: sliceId });
check("start_print refuses while printing", busy.err && busy.text.includes("RUNNING"), busy.text);
await call("stop_print");
await new Promise((r) => setTimeout(r, 2500)); // mock status tick
const started = await call("start_print", { slice_id: sliceId, timelapse: false });
check("start_print uploads + starts", !started.err && started.text.includes("已开始打印"), started.text);
await new Promise((r) => setTimeout(r, 2500)); // printers report state changes a moment later
const status = await call("get_status");
check("get_status shows the new job", status.text.includes("RUNNING") && status.text.includes("e2e_box"), status.text.split("\n").slice(0, 4).join(" | "));
const sd = await call("list_sd_files", { path: "/cache" });
const sdFile = sd.text.split("\n").find((l) => l.startsWith("e2e_box"))?.split(/\s+/)[0];
const missing = await fetch(`${base}/api/printers/p1s/file?path=/cache/nope.3mf`, { headers: { authorization: `Bearer ${token}` } });
check("missing SD file is 404, not 500", missing.status === 404, missing.status);
check("printed file is on the (mock) SD card", !!sdFile, sd.text);
const hist = await call("list_history", { limit: 3 });
check("history records an mcp print", hist.text.split("\n")[0].includes("来源 mcp"), hist.text.split("\n")[0]);

// --- download via curl
const dl = await call("get_download", { kind: "slice", id: sliceId });
const dlCmd = dl.text.split("\n").find((l) => l.startsWith("curl "));
execSync(dlCmd, { cwd: work });
const dlName = dlCmd.match(/-o '([^']+)'/)[1];
check("get_download (slice) via curl", statSync(join(work, dlName)).size > 1000, `${dlName} ${statSync(join(work, dlName)).size} B`);
const dlSd = await call("get_download", { kind: "sd", path: `/cache/${sdFile}` });
const sdCmd = dlSd.text.split("\n").find((l) => l.startsWith("curl "));
execSync(sdCmd, { cwd: work });
check("get_download (sd) via curl", statSync(join(work, sdFile)).size === statSync(join(work, dlName)).size);

// --- print a file already on the SD card
await call("stop_print");
await new Promise((r) => setTimeout(r, 2500));
const sdPrint = await call("print_sd_file", { path: `/cache/${sdFile}` });
check("print_sd_file", !sdPrint.err && sdPrint.text.includes("已开始打印"), sdPrint.text);
const notSliced = await call("print_sd_file", { path: "/cache/missing.3mf" });
check("print_sd_file on a missing file errors", notSliced.err, notSliced.text);

// --- misc
const skip = await call("skip_objects", { object_ids: [1] });
check("skip_objects", !skip.err, skip.text);
const temp = await call("set_temperature", { target: "nozzle", temperature: 0 });
check("set_temperature", !temp.err, temp.text);
const snap = await call("get_camera_snapshot");
check("get_camera_snapshot returns image or a readable error", snap.content.some((c) => c.type === "image") || (snap.err && snap.text.length > 0), snap.text);
const ambiguous = await call("get_status", { printer: "does-not-exist" });
check("unknown printer lists candidates", ambiguous.err && ambiguous.text.includes("p1s"), ambiguous.text);

await client.close();
console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`}`);
process.exit(failures ? 1 : 0);
