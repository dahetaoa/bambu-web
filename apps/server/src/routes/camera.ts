import { Hono } from "hono";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PrinterManager } from "../printer-manager.js";
import { errorResponse } from "../util.js";

/**
 * /api/printers/:id/camera/stream   multipart/x-mixed-replace MJPEG (native <img> on iOS/Android/desktop)
 * /api/printers/:id/camera/snapshot single JPEG
 *
 * The stream writes straight to Node's ServerResponse instead of a web
 * ReadableStream: only the raw socket reliably tells us when a phone closed
 * the tab, and a leaked viewer would pin the printer's scarce camera slot.
 */
export function cameraRoutes(printers: PrinterManager) {
  const app = new Hono();

  app.get("/:id/camera/snapshot", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const jpeg = await h.camera.snapshot();
      return new Response(new Uint8Array(jpeg), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/:id/camera/state", (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      return c.json({ state: h.camera.state, fps: h.camera.fps, viewers: h.camera.subscriberCount, lastFrameAt: h.camera.lastFrameAt || null, lastError: h.camera.lastError });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  return app;
}

const BOUNDARY = "bambuframe";
const STREAM_RE = /^\/api\/printers\/([^/]+)\/camera\/stream(?:\?.*)?$/;

export function isCameraStream(req: IncomingMessage): boolean {
  return req.method === "GET" && !!req.url && STREAM_RE.test(req.url);
}

/**
 * Raw Node handler installed *in front of* Hono. Returns true when the
 * request was an MJPEG stream and has been taken over.
 */
export function handleCameraStream(req: IncomingMessage, res: ServerResponse, printers: PrinterManager): boolean {
  const m = req.method === "GET" && req.url ? STREAM_RE.exec(req.url) : null;
  if (!m) return false;
  let h;
  try {
    h = printers.get(decodeURIComponent(m[1]));
  } catch (e) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: (e as Error).message }));
    return true;
  }
  res.writeHead(200, {
    "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
    "Cache-Control": "no-cache, no-store, must-revalidate",
    Pragma: "no-cache",
    Connection: "close",
    "X-Accel-Buffering": "no",
  });
  res.write(`--${BOUNDARY}\r\n`);

  let closed = false;
  let dropped = 0;
  const end = () => {
    if (closed) return;
    closed = true;
    detach();
    try {
      res.end();
    } catch {}
  };
  const detach = h.camera.subscribe((jpeg) => {
    if (closed) return;
    // Backpressure: skip frames while the socket buffer is still draining;
    // a client that never drains for ~30 frames is gone.
    if (res.writableLength > 2 * 1024 * 1024) {
      if (++dropped > 30) end();
      return;
    }
    dropped = 0;
    res.write(`Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
    res.write(jpeg);
    res.write(`\r\n--${BOUNDARY}\r\n`);
  });
  req.on("close", end);
  req.on("error", end);
  res.on("close", end);
  res.on("error", end);
  req.socket?.setNoDelay(true);
  return true;
}
