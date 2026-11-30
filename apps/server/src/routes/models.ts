import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AppContext } from "../services/context.js";
import { ingestModel, deleteModel, publicModel, publicSlice } from "../services/models.js";
import { errorResponse } from "../util.js";
import { serveFile } from "./files.js";
import { MODEL_UNITS, modelUnit } from "../model-units.js";

export { publicModel, publicSlice };

/** Uploaded model library. Files live under data/uploads/<id>/<filename>. */
export function modelRoutes(ctx: AppContext) {
  const { db } = ctx;
  const app = new Hono();

  app.get("/", (c) => c.json(db.listModels().map(publicModel)));

  app.post("/", async (c) => {
    try {
      const body = await c.req.parseBody();
      const file = body.file;
      if (!(file instanceof File)) throw Object.assign(new Error("缺少 file 字段"), { status: 400 });
      const { model, duplicate } = ingestModel(ctx, Buffer.from(await file.arrayBuffer()), file.name);
      return duplicate ? c.json({ ...publicModel(model), duplicate: true }) : c.json(publicModel(model), 201);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/:id", (c) => {
    const m = db.getModel(c.req.param("id"));
    if (!m) return c.json({ error: "not found" }, 404);
    return c.json({ ...publicModel(m), slices: db.listSlices(m.id).map(publicSlice) });
  });

  app.post("/:id/unit", async (c) => {
    try {
      const m = db.getModel(c.req.param("id"));
      if (!m) return c.json({ error: "模型不存在" }, 404);
      const meta = m.meta ? JSON.parse(m.meta) : {};
      if (!modelUnit(m.ext, meta)) return c.json({ error: "此格式使用文件自身的单位，不支持重新指定导入单位" }, 400);
      const body = await c.req.json();
      const unit = MODEL_UNITS.find((u) => u.id === body?.unit);
      if (!unit) return c.json({ error: "请选择有效的模型单位" }, 400);
      const updated = { ...meta, importUnit: unit.id };
      db.updateModelMeta(m.id, updated);
      return c.json(publicModel({ ...m, meta: JSON.stringify(updated) }));
    } catch (e) { return errorResponse(c, e); }
  });

  /** Raw file for the browser-side 3D viewer. */
  app.get("/:id/file", (c) => {
    const m = db.getModel(c.req.param("id"));
    if (!m || !fs.existsSync(m.path)) return c.json({ error: "not found" }, 404);
    return serveFile(c.req.raw, m.path);
  });

  app.get("/:id/thumbnail", (c) => {
    const m = db.getModel(c.req.param("id"));
    if (!m) return c.json({ error: "not found" }, 404);
    const p = path.join(path.dirname(m.path), "plate_1.png");
    if (!fs.existsSync(p)) return c.body(null, 404);
    return serveFile(c.req.raw, p);
  });

  app.delete("/:id", (c) => {
    try {
      deleteModel(ctx, c.req.param("id"));
      return c.json({ ok: true });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  return app;
}
