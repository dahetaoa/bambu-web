import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import { SCENARIO_PRESETS, TUNABLE_SETTINGS, BED_TYPES, SETTING_DOCS, readZipEntries, extractZipEntry } from "@bambu-web/core";
import type { AppContext } from "../services/context.js";
import { enqueueSlice, sliceRequestSchema } from "../services/slicing.js";
import { publicSlice } from "../services/models.js";
import { errorResponse } from "../util.js";
import { serveFile } from "./files.js";
import builtins from "../builtin-profiles.json" with { type: "json" };
import { MODEL_UNITS } from "../model-units.js";
import { resolvedScenarioPreset } from "../services/scenario-presets.js";

export function slicingRoutes(ctx: AppContext) {
  const { db, catalog } = ctx;
  const app = new Hono();

  // ---- catalog ----
  app.get("/profiles/machines", (c) => c.json(catalog?.machines() ?? builtins.machines));
  app.get("/profiles/processes", (c) => c.json(catalog?.processes(c.req.query("machine") || undefined) ?? []));
  app.get("/profiles/filaments", (c) => {
    const machine = c.req.query("machine");
    return c.json(catalog?.filaments(machine) ?? (!machine || machine === builtins.machine ? builtins.filaments : []));
  });
  app.get("/profiles/skus", (c) => c.json(catalog?.skuNames() ?? builtins.skus));
  app.get("/profiles/config", (c) => {
    const category = c.req.query("category") as "machine" | "process" | "filament";
    const name = c.req.query("name") ?? "";
    const flat = catalog?.flatConfig(category, name) ?? (category === "process"
      ? (builtins.processConfigs as Record<string, unknown>)[name] : undefined);
    return flat ? c.json(flat) : c.json({ error: "not found" }, 404);
  });
  app.get("/presets", (c) => {
    const filament = c.req.query("filament");
    const presets = filament ? SCENARIO_PRESETS.map((p) => resolvedScenarioPreset(catalog, p.id, {
      filaments: [filament], machine: c.req.query("machine"), layerHeight: c.req.query("layer_height"),
    })!) : SCENARIO_PRESETS;
    return c.json({ presets, tunables: TUNABLE_SETTINGS, bedTypes: BED_TYPES, modelUnits: MODEL_UNITS, slicerAvailable: !!catalog,
      materialNote: presets.some((p) => p.materialTuning) ? "已应用 PETG 表面优化；手动微调优先。" : undefined });
  });
  app.get("/setting-docs", (c) => c.json(SETTING_DOCS));

  // ---- jobs ----
  app.post("/slices", async (c) => {
    if (!catalog) return c.json({ error: "服务器尚未启用在线切片；打印参数已可独立选择和保存。" }, 503);
    try {
      const parsed = sliceRequestSchema.safeParse(await c.req.json());
      if (!parsed.success) return c.json({ error: "切片参数无效", details: parsed.error.issues }, 400);
      return c.json(publicSlice(enqueueSlice(ctx, parsed.data, "web")), 202);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/slices", (c) => c.json(db.listSlices(c.req.query("modelId") || undefined).map(publicSlice)));

  app.get("/slices/:id", (c) => {
    const s = db.getSlice(c.req.param("id"));
    return s ? c.json(publicSlice(s)) : c.json({ error: "not found" }, 404);
  });

  app.get("/slices/:id/file", (c) => {
    const s = db.getSlice(c.req.param("id"));
    if (!s?.output_path || !fs.existsSync(s.output_path)) return c.json({ error: "not found" }, 404);
    return serveFile(c.req.raw, s.output_path, path.basename(s.output_path));
  });

  app.get("/slices/:id/gcode", (c) => {
    const sRow = db.getSlice(c.req.param("id"));
    if (!sRow?.output_path || !fs.existsSync(sRow.output_path)) return c.json({ error: "not found" }, 404);
    const plate = c.req.query("plate") ?? "1";
    try {
      const buf = fs.readFileSync(sRow.output_path);
      const entries = readZipEntries(buf);
      const entry = entries.get(`Metadata/plate_${plate}.gcode`);
      if (!entry) return c.json({ error: "no gcode for plate" }, 404);
      const gcode = extractZipEntry(buf, entry);
      return new Response(new Uint8Array(gcode), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, max-age=3600" } });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/slices/:id/thumbnail", (c) => {
    const s = db.getSlice(c.req.param("id"));
    if (!s?.output_path) return c.body(null, 404);
    const plate = c.req.query("plate") ?? "1";
    const p = path.join(path.dirname(s.output_path), `plate_${plate}.png`);
    if (!fs.existsSync(p)) return c.body(null, 404);
    return serveFile(c.req.raw, p);
  });

  return app;
}
