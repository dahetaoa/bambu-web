import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { SliceRow } from "../db.js";
import type { SliceRequest } from "../slice-jobs.js";
import { modelUnit } from "../model-units.js";
import { httpError, type AppContext, type Source } from "./context.js";
import { requireModel } from "./models.js";
import { resolvedScenarioPreset } from "./scenario-presets.js";

/** Machine used when a scenario preset is chosen without naming a machine (the web UI flow). */
export const DEFAULT_MACHINE = "Bambu Lab P1S 0.4 nozzle";

export const sliceRequestSchema = z.object({
  modelId: z.string(),
  printerId: z.string().optional(),
  machine: z.string().optional(),
  presetId: z.string().optional(),
  process: z.string().optional(),
  filaments: z.array(z.string()).min(1).optional(),
  overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  bedType: z.string().optional(),
  plate: z.number().int().min(0).optional(),
  arrange: z.boolean().optional(),
  orient: z.boolean().optional(),
  scale: z.number().finite().positive().optional(),
  rotate: z.number().finite().optional(),
  repetitions: z.number().int().min(1).max(64).optional(),
  importUnit: z.enum(["mm", "cm", "m", "in", "ft", "um"]).optional(),
  trayGlobal: z.number().int().optional(),
  templateSliceId: z.string().optional(),
  templateModelId: z.string().optional(),
});
export type SliceRequestInput = z.infer<typeof sliceRequestSchema>;

/**
 * Validate and queue a slice. Model units are applied here so the web UI
 * and the MCP tools produce identically scaled output.
 */
export function enqueueSlice(ctx: AppContext, req: SliceRequestInput, source: Source): SliceRow {
  if (!ctx.catalog) throw httpError(503, "服务器尚未启用在线切片；打印参数已可独立选择和保存。");
  const model = requireModel(ctx, req.modelId);
  const unit = modelUnit(model.ext, model.meta ? JSON.parse(model.meta) : null);
  if (req.importUnit && req.importUnit !== unit?.id) {
    throw httpError(409, "模型单位已在其他页面更新，请重新打开模型后再切片");
  }
  const scale = (req.scale ?? 1) * (unit?.mmPerUnit ?? 1);
  if (!Number.isFinite(scale) || scale <= 0) throw httpError(400, "模型尺寸换算比例无效");
  if (req.templateSliceId && req.templateModelId) throw httpError(400, "templateSliceId 与 templateModelId 只能选一个");

  const settings = resolveTemplate(ctx, req);
  const machine = req.machine ?? (req.presetId ? DEFAULT_MACHINE : undefined);
  const preset = req.presetId ? resolvedScenarioPreset(ctx.catalog, req.presetId, {
    filaments: req.filaments, machine, process: req.process, layerHeight: req.overrides?.layer_height,
  }) : undefined;
  const overrides = { ...(preset?.overrides ?? {}), ...(req.overrides ?? {}) };
  // An explicit layer count is a user decision, including open-top models. Do
  // not let the new minimum thickness silently override that count.
  if (preset?.materialTuning && req.overrides?.top_shell_layers !== undefined && req.overrides.top_shell_thickness === undefined) {
    overrides.top_shell_thickness = 0;
  }
  const full: SliceRequest = { ...req, overrides, machine, scale, importUnit: unit?.id };
  return ctx.jobs.enqueue(full, { input: model.path, settings, source });
}

/** Template ids -> file path. Only library files are reachable, never arbitrary server paths. */
function resolveTemplate(ctx: AppContext, req: SliceRequestInput): string | undefined {
  if (req.templateSliceId) {
    const s = ctx.db.getSlice(req.templateSliceId);
    if (!s || s.status !== "done" || !s.output_path || !fs.existsSync(s.output_path)) throw httpError(404, `模板切片 ${req.templateSliceId} 不存在或尚未完成`);
    return s.output_path;
  }
  if (req.templateModelId) {
    const m = requireModel(ctx, req.templateModelId);
    if (![".3mf", ".json"].includes(path.extname(m.path).toLowerCase())) throw httpError(400, "模板必须是已切片的 3MF 或设置 .json");
    return m.path;
  }
  return undefined;
}

export function requireSlice(ctx: AppContext, id: string): SliceRow {
  const s = ctx.db.getSlice(id);
  if (!s) throw httpError(404, `切片 ${id} 不存在`);
  return s;
}

/** Resolve once the job leaves queued/running, or after `ms` with its current state. */
export function waitSlice(ctx: AppContext, id: string, ms: number): Promise<SliceRow> {
  const current = requireSlice(ctx, id);
  if (current.status === "done" || current.status === "failed" || ms <= 0) return Promise.resolve(current);
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      ctx.jobs.off("job", onJob);
      resolve(requireSlice(ctx, id));
    };
    const onJob = (e: { id: string; status: string }) => {
      if (e.id === id && (e.status === "done" || e.status === "failed")) finish();
    };
    const timer = setTimeout(finish, ms);
    ctx.jobs.on("job", onJob);
  });
}
