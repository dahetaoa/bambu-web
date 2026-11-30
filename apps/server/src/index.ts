import { getRequestListener } from "@hono/node-server";
import { createServer } from "node:http";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { ProfileCatalog } from "@bambu-web/core";
import { loadConfig } from "./config.js";
import { Db } from "./db.js";
import { PrinterManager } from "./printer-manager.js";
import { SliceJobs } from "./slice-jobs.js";
import { attachWebSocket } from "./ws.js";
import { MediaCache } from "./media.js";
import { serveFile } from "./routes/files.js";
import { printerRoutes } from "./routes/printer.js";
import { cameraRoutes, handleCameraStream, isCameraStream } from "./routes/camera.js";
import { fileRoutes } from "./routes/files.js";
import { modelRoutes } from "./routes/models.js";
import { slicingRoutes } from "./routes/slicing.js";
import { printRoutes } from "./routes/print.js";
import { PrinterDiscovery } from "./discovery.js";
import type { AppContext } from "./services/context.js";
import { Auth, nodeHeaders } from "./auth/auth.js";
import { requireAuth } from "./auth/middleware.js";
import { authRoutes } from "./routes/auth.js";
import { transferRoutes } from "./routes/transfer.js";
import { handleMcp, isMcpRequest } from "./mcp/handler.js";

const cfg = loadConfig();
const db = new Db(cfg.dataDir);
const printers = new PrinterManager(cfg, db);
const discovery = new PrinterDiscovery({ ...cfg.discovery, onPrinter: (device) => printers.discover(device) });
const jobs = new SliceJobs(cfg, db);
const media = new MediaCache(cfg.cacheDir);
let catalog: ProfileCatalog | null = null;
try {
  catalog = new ProfileCatalog(cfg.slicerCli);
  console.log(`slicer: ${catalog.cliPath}`);
} catch (err) {
  console.warn(`slicer unavailable: ${(err as Error).message}`);
}

const ctx: AppContext = { cfg, db, printers, jobs, media, catalog };
const auth = new Auth(db, cfg.auth);
await auth.bootstrap();

const app = new Hono();
// Same-origin only by default: a wildcard CORS policy on a public, cookie-authenticated API invites abuse.
if (cfg.auth.allowedOrigins.length > 0) app.use("/api/*", cors({ origin: cfg.auth.allowedOrigins, credentials: true }));
if (process.env.NODE_ENV !== "production") app.use("/api/*", logger());

// Unauthenticated (Docker health check): no printer details here.
app.get("/api/health", (c) => c.json({ ok: true }));
app.use("/api/*", requireAuth(auth));
app.route("/api/auth", authRoutes(auth));
app.get("/api/discovery", (c) => c.json(discovery.status));
app.route("/api/printers", printerRoutes(ctx));
app.route("/api/printers", cameraRoutes(printers));
app.route("/api/printers", fileRoutes(ctx));
app.get("/api/media/:key", (c) => {
  const hit = media.get(c.req.param("key"));
  if (!hit) return c.json({ error: "not ready" }, 404);
  return serveFile(c.req.raw, hit.file);
});
app.route("/api/models", modelRoutes(ctx));
app.route("/api", slicingRoutes(ctx));
app.route("/api/print", printRoutes(ctx));
app.route("/api/transfer", transferRoutes(ctx));
app.notFound((c) => (c.req.path.startsWith("/api/") ? c.json({ error: "not found" }, 404) : spaFallback(c.req.path)));

// Static web app (built by apps/web) — served from the same origin so the
// phone/iPad only needs one URL.
const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = [path.resolve(here, "../../web/dist"), path.resolve(here, "../../../web/dist")].find((p) => fs.existsSync(path.join(p, "index.html")));
if (webDist) {
  const rel = path.relative(process.cwd(), webDist);
  app.use("/*", serveStatic({ root: rel }));
  console.log(`web: serving ${webDist}`);
} else {
  console.log("web: no build found (run `pnpm --filter @bambu-web/web build`); dev server on :5173 proxies to this API");
}
function spaFallback(_p: string) {
  if (webDist) return new Response(fs.readFileSync(path.join(webDist, "index.html")), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  return new Response("bambu-web API is running. Build the web app to serve the UI here.", { status: 200 });
}

const listener = getRequestListener(app.fetch);
const server = createServer((req, res) => {
  // MJPEG must bypass Hono/middleware: only the raw socket tells us reliably
  // when a phone closed the tab, and a leaked viewer pins the camera slot.
  // Raw handlers therefore do their own auth check.
  if (isMcpRequest(req)) return void handleMcp(req, res, ctx, auth);
  if (isCameraStream(req)) {
    if (!auth.resolve(nodeHeaders(req.headers), req.socket.remoteAddress)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "未登录或登录已过期", code: "UNAUTHENTICATED" }));
      return;
    }
    if (handleCameraStream(req, res, printers)) return;
  }
  void listener(req, res);
});
server.listen(cfg.port, cfg.host, () => {
  const addrs = Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal && a.address.startsWith("192.168."))
    .map((a) => a!.address);
  console.log(`bambu-web listening on http://${cfg.host}:${cfg.port}${cfg.mock ? " (MOCK)" : ""}`);
  for (const a of addrs) console.log(`  LAN: http://${a}:${cfg.port}`);
});
attachWebSocket(server, printers, jobs, media, auth);
void discovery.start().catch((error) => console.error(`discovery: ${error.message}`));

const shutdown = () => {
  console.log("shutting down");
  discovery.stop();
  printers.stopAll();
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
