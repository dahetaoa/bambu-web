import { Hono } from "hono";
import * as path from "node:path";
import type { AppContext } from "../services/context.js";
import { httpError } from "../services/context.js";
import { openTransfer, type DownloadTarget, type UploadTarget } from "../services/transfer.js";
import { ingestModel } from "../services/models.js";
import { fetchSdFile } from "../services/files.js";
import { errorResponse } from "../util.js";
import { serveFile } from "./files.js";

/**
 * /api/transfer/:token — public (the token is the credential):
 *   POST  upload a model: `curl -F file=@model.stl` or `curl --data-binary @model.stl`
 *   GET   download a slice / model / SD-card file (Range supported)
 */
export function transferRoutes(ctx: AppContext) {
  const app = new Hono();

  app.post("/:token", async (c) => {
    try {
      const declared = Number(c.req.header("content-length") ?? 0);
      if (declared > ctx.cfg.uploadMaxBytes) throw httpError(413, `文件超过上限 ${Math.round(ctx.cfg.uploadMaxBytes / 1024 / 1024)} MB`);
      const target = openTransfer(ctx, c.req.param("token"), "upload") as UploadTarget;
      let buf: Buffer;
      let name = target.filename;
      if ((c.req.header("content-type") ?? "").startsWith("multipart/form-data")) {
        const file = (await c.req.parseBody()).file;
        if (!(file instanceof File)) throw httpError(400, "缺少 file 字段（curl -F file=@路径）");
        buf = Buffer.from(await file.arrayBuffer());
        // Keep the requested name unless the uploaded file says otherwise with a usable extension.
        if (file.name && path.extname(file.name)) name = file.name;
      } else {
        buf = Buffer.from(await c.req.arrayBuffer());
      }
      if (buf.length === 0) throw httpError(400, "文件为空");
      if (buf.length > target.maxBytes) throw httpError(413, `文件超过上限 ${Math.round(target.maxBytes / 1024 / 1024)} MB`);
      const { model, duplicate } = ingestModel(ctx, buf, name);
      const meta = model.meta ? JSON.parse(model.meta) : {};
      return c.json({
        modelId: model.id,
        name: model.name,
        ext: model.ext,
        size: model.size,
        duplicate,
        sliced: !!meta.sliced,
        plates: meta.plates ?? null,
        next: `inspect_model model_id=${model.id}, then slice_model model_id=${model.id}`,
      }, duplicate ? 200 : 201);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/:token", async (c) => {
    try {
      const target = openTransfer(ctx, c.req.param("token"), "download") as DownloadTarget;
      if (target.type === "file") return serveFile(c.req.raw, target.path, target.name, true);
      const h = ctx.printers.get(target.printerId);
      return serveFile(c.req.raw, await fetchSdFile(ctx, h, target.path), target.path, true);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  return app;
}
