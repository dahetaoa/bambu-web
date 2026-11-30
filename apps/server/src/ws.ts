import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import type { PrinterManager } from "./printer-manager.js";
import type { SliceJobs } from "./slice-jobs.js";
import type { MediaCache } from "./media.js";
import { nodeHeaders, type Auth } from "./auth/auth.js";

/**
 * One WebSocket endpoint (/ws) that pushes:
 *   {type:"status", printerId, status}           merged printer status (throttled to ~2/s)
 *   {type:"connection", printerId, connection}   MQTT connection state
 *   {type:"camera", printerId, camera}           camera state
 *   {type:"job", job}                            slicing job progress
 *   {type:"print", printerId, job}               print job lifecycle
 */
export function attachWebSocket(server: Server, printers: PrinterManager, jobs: SliceJobs, media: MediaCache, auth: Auth) {
  const wss = new WebSocketServer({
    server,
    path: "/ws",
    // Browsers send cookies with cross-site WebSocket handshakes, so check Origin as well.
    verifyClient: ({ req }, done) => {
      const get = nodeHeaders(req.headers);
      const p = auth.resolve(get, req.socket.remoteAddress);
      if (!p) return done(false, 401, "Unauthorized");
      if (p.kind === "session" && !auth.originAllowed(get)) return done(false, 403, "Forbidden");
      done(true);
    },
  });

  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(data);
  };

  // Throttle status pushes per printer: P1 can emit several deltas per second.
  printers.on("printers", (list) => broadcast({ type: "printers", printers: list }));
  const pending = new Map<string, NodeJS.Timeout>();
  printers.on("status", (printerId: string, status: unknown) => {
    if (pending.has(printerId)) return;
    pending.set(
      printerId,
      setTimeout(() => {
        pending.delete(printerId);
        const h = printers.get(printerId);
        broadcast({ type: "status", printerId, status: h.printer.cachedStatus, at: Date.now() });
      }, 400),
    );
    void status;
  });
  printers.on("connection", (printerId: string, connection: unknown) => broadcast({ type: "connection", printerId, connection }));
  printers.on("camera", (printerId: string, camera: unknown) => broadcast({ type: "camera", printerId, camera }));
  printers.on("job", (printerId: string, job: unknown) => broadcast({ type: "print", printerId, job }));
  jobs.on("job", (job: unknown) => broadcast({ type: "job", job }));
  media.on("media", (job: unknown) => broadcast({ type: "media", job }));

  wss.on("connection", (socket) => {
    // Initial snapshot so a fresh page renders immediately.
    for (const p of printers.list()) {
      const h = printers.get(p.id);
      socket.send(JSON.stringify({ type: "connection", printerId: p.id, connection: p.connection }));
      socket.send(JSON.stringify({ type: "status", printerId: p.id, status: h.printer.cachedStatus, at: Date.now() }));
    }
    socket.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "ping") socket.send(JSON.stringify({ type: "pong", at: Date.now() }));
      } catch {}
    });
  });

  return wss;
}
