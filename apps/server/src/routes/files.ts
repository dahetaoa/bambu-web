import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AppContext } from "../services/context.js";
import { checkSdPath, listSd, fetchSdFile, deleteSd } from "../services/files.js";
import { errorResponse } from "../util.js";

/**
 * SD-card browsing over FTPS plus a local download cache so timelapse videos
 * can be streamed with HTTP range requests (needed by iOS <video>).
 */
export function fileRoutes(ctx: AppContext) {
  const { printers, media } = ctx;
  const app = new Hono();

  app.get("/:id/files", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const dir = c.req.query("path") ?? "/";
      return c.json({ path: dir, files: await listSd(h, dir) });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/:id/timelapse", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const [videos, thumbs] = await Promise.all([
        h.ftp.list("/timelapse").catch(() => []),
        h.ftp.list("/timelapse/thumbnail").catch(() => []),
      ]);
      const thumbSet = new Set(thumbs.map((t) => t.name.replace(/\.[^.]+$/, "")));
      const items = videos
        .filter((v) => v.type === "file" && /\.(mp4|avi|mov)$/i.test(v.name))
        .map((v) => ({
          name: v.name,
          size: v.size,
          date: dateFromName(v.name) ?? v.date,
          path: `/timelapse/${v.name}`,
          thumbnail: thumbSet.has(v.name.replace(/\.[^.]+$/, "")) ? `/timelapse/thumbnail/${v.name.replace(/\.[^.]+$/, "")}.jpg` : null,
          cached: !!media.get(media.key(h.config.id, `/timelapse/${v.name}`)),
        }))
        .sort((a, b) => b.date.localeCompare(a.date));
      return c.json({ items, thumbnails: thumbs.map((t) => t.name) });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  /** Prepare a playable copy of a timelapse (download + transcode); poll until state=ready. */
  app.get("/:id/media", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const remote = checkSdPath(c.req.query("path"));
      const size = c.req.query("size") ? Number(c.req.query("size")) : undefined;
      return c.json(media.ensure(h, remote, size));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  /** Download (and cache) any SD-card file; supports Range for cached media. */
  app.get("/:id/file", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const remote = checkSdPath(c.req.query("path"));
      return serveFile(c.req.raw, await fetchSdFile(ctx, h, remote), remote);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.delete("/:id/file", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      await deleteSd(ctx, h, c.req.query("path") ?? "");
      return c.json({ ok: true });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  return app;
}

/** "video_2026-05-21_16-23-48.avi" -> "2026-05-21T16:23:48" (printer local time, no zone) */
function dateFromName(name: string): string | undefined {
  const m = name.match(/(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : undefined;
}

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".3mf": "application/vnd.ms-package.3dmanufacturing-3dmodel+xml",
  ".gcode": "text/plain",
  ".json": "application/json",
  ".txt": "text/plain",
  ".log": "text/plain",
};

export function serveFile(req: Request, local: string, downloadName?: string, attachment = false): Response {
  const stat = fs.statSync(local);
  const ext = path.extname(local).toLowerCase();
  const type = MIME[ext] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
  };
  if (downloadName && (attachment || (!type.startsWith("video/") && !type.startsWith("image/")))) {
    headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(downloadName))}`;
  }
  const range = req.headers.get("range");
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : Math.min(start + 4 * 1024 * 1024 - 1, stat.size - 1);
      if (start >= stat.size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${stat.size}` } });
      headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
      headers["Content-Length"] = String(end - start + 1);
      return new Response(nodeToWeb(fs.createReadStream(local, { start, end })), { status: 206, headers });
    }
  }
  headers["Content-Length"] = String(stat.size);
  return new Response(nodeToWeb(fs.createReadStream(local)), { status: 200, headers });
}

function nodeToWeb(stream: fs.ReadStream): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
      stream.on("end", () => controller.close());
      stream.on("error", (err) => controller.error(err));
    },
    cancel() {
      stream.destroy();
    },
  });
}
