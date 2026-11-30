import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { analyze3mf, selectPlate, requiredFilaments, collectTrays, matchFilaments, buildAmsMapping, buildExternalMapping, describeMatches, AmsMatchError, type ThreeMfInfo } from "@bambu-web/core";
import type { PrintRow } from "../db.js";
import type { PrinterHandle } from "../printer-manager.js";
import { httpError, type AppContext, type Source } from "./context.js";
import { fetchSdFile, checkSdPath } from "./files.js";

export const planRequestSchema = z.object({
  sliceId: z.string(),
  printerId: z.string().optional(),
  plate: z.number().int().min(1).optional(),
  useAms: z.boolean().default(true),
  amsMapping: z.array(z.number().int()).optional(),
});
export type PlanRequest = z.input<typeof planRequestSchema>;

export const printOptionsSchema = z.object({
  bedLeveling: z.boolean().default(true),
  flowCali: z.boolean().default(false),
  vibrationCali: z.boolean().default(false),
  layerInspect: z.boolean().default(false),
  timelapse: z.boolean().default(false),
  bedType: z.string().default("auto"),
});
export const startRequestSchema = planRequestSchema.merge(printOptionsSchema);
export type StartRequest = z.input<typeof startRequestSchema>;

/** Plate + filament→tray mapping for a 3MF on a given printer. */
function mapFilaments(h: PrinterHandle, info: ThreeMfInfo, req: { plate?: number; useAms?: boolean; amsMapping?: number[] }) {
  const plate = selectPlate(info, req.plate);
  let mapping: number[];
  let summary: string;
  if (req.amsMapping && req.amsMapping.length > 0) {
    mapping = req.amsMapping;
    summary = `手动映射 [${mapping.join(", ")}]`;
  } else if (req.useAms === false) {
    mapping = buildExternalMapping(plate.usedFilamentPositions, info.projectFilamentCount);
    summary = `外挂料盘 [${mapping.join(", ")}]`;
  } else {
    const required = requiredFilaments(info, plate);
    const status = h.printer.cachedStatus;
    if (!status.ams?.ams) throw httpError(503, "尚未收到 AMS 状态，请稍后重试或先刷新状态");
    const trays = collectTrays(status);
    try {
      const matches = matchFilaments(required, trays);
      mapping = buildAmsMapping(matches, info.projectFilamentCount);
      summary = describeMatches(matches);
    } catch (err) {
      if (err instanceof AmsMatchError) throw Object.assign(err, { status: 422 });
      throw err;
    }
  }
  return { plate, mapping, summary };
}

/** Preview plate + mapping for a finished slice without printing. */
export function planPrint(ctx: AppContext, reqIn: PlanRequest) {
  const req = planRequestSchema.parse(reqIn);
  const slice = ctx.db.getSlice(req.sliceId);
  if (!slice || slice.status !== "done" || !slice.output_path || !fs.existsSync(slice.output_path)) {
    throw httpError(404, "切片结果不存在或尚未完成");
  }
  const h = ctx.printers.get(req.printerId ?? slice.printer_id ?? undefined);
  const model = ctx.db.getModel(slice.model_id);
  const info = analyze3mf(fs.readFileSync(slice.output_path));
  const { plate, mapping, summary } = mapFilaments(h, info, req);
  return {
    h,
    slice,
    model,
    info,
    plate,
    mapping,
    summary,
    plateIndex: plate.index,
    predictionSeconds: plate.predictionSeconds,
    weightGrams: plate.weightGrams,
    filaments: plate.filaments,
  };
}

/** The JSON-safe part of a plan (what /api/print/plan returns). */
export function publicPlan(p: ReturnType<typeof planPrint>) {
  const { h: _h, slice: _s, model: _m, info: _i, plate: _p, ...result } = p;
  return result;
}

function assertIdle(h: PrinterHandle) {
  const status = h.printer.cachedStatus;
  if (status.gcode_state && ["RUNNING", "PAUSE", "PREPARE"].includes(status.gcode_state)) {
    throw httpError(409, `打印机正在 ${status.gcode_state}，请先停止当前任务`);
  }
}

/**
 * Start a print from a finished slice:
 *   1. derive plate + AMS mapping (auto-match filaments against the live AMS
 *      inventory unless the caller passes an explicit mapping),
 *   2. FTPS upload to /cache/<name>.3mf (or / on H2),
 *   3. print.project_file,
 *   4. record in history; the manager tracks progress until FINISH/FAILED.
 */
export async function startPrint(ctx: AppContext, reqIn: StartRequest, source: Source) {
  const req = startRequestSchema.parse(reqIn);
  const { h, slice, model, plate, mapping, summary } = planPrint(ctx, req);
  assertIdle(h);
  const base = path.basename(slice.output_path!, ".3mf").replace(/[^\w.\-]+/g, "_");
  const remoteName = `${base}_${Date.now().toString(36)}.3mf`;
  const dir = h.printer.isH2 ? "/" : "/cache/";
  await h.ftp.upload(slice.output_path!, `${dir}${remoteName}`.replace("//", "/"));
  const res = await h.printer.startProject({
    file: remoteName,
    dir,
    plate: plate.index,
    ams_mapping: mapping,
    md5: plate.gcodeMd5,
    bed_type: req.bedType,
    bed_leveling: req.bedLeveling,
    flow_cali: req.flowCali,
    vibration_cali: req.vibrationCali,
    layer_inspect: req.layerInspect,
    timelapse: req.timelapse,
    use_ams: req.useAms,
    subtask_name: model?.name ?? base,
  });
  if (res.result && res.result !== "success") {
    throw httpError(502, `打印机拒绝了打印指令：${res.reason ?? res.result}`, { details: res });
  }
  const thumb = path.join(path.dirname(slice.output_path!), `plate_${plate.index}.png`);
  const row = ctx.db.insertPrint({
    printer_id: h.config.id,
    slice_id: slice.id,
    model_id: slice.model_id,
    file_name: remoteName,
    subtask_name: model?.name ?? base,
    params: JSON.stringify({ ...req, plate: plate.index, amsMapping: mapping, summary, sliceSettings: JSON.parse(slice.settings) }),
    status: "started",
    progress: 0,
    started_at: new Date().toISOString(),
    finished_at: null,
    est_seconds: plate.predictionSeconds ?? null,
    weight_grams: plate.weightGrams ?? null,
    thumbnail: fs.existsSync(thumb) ? `/api/slices/${slice.id}/thumbnail?plate=${plate.index}` : null,
    note: null,
    source,
  });
  ctx.db.addEvent(h.config.id, "print:start", { printId: row.id, file: remoteName, mapping, source });
  return { print: row, response: res, summary, plate, printer: h };
}

export const sdPrintRequestSchema = z
  .object({
    printerId: z.string().optional(),
    path: z.string(),
    plate: z.number().int().min(1).optional(),
    useAms: z.boolean().default(true),
    amsMapping: z.array(z.number().int()).optional(),
  })
  .merge(printOptionsSchema);
export type SdPrintRequest = z.input<typeof sdPrintRequestSchema>;

/**
 * Print a sliced 3MF that is already on the printer's SD card (e.g. sent by
 * Bambu Studio earlier): fetch it once to read plate/MD5/filaments, then
 * start it in place — no re-upload.
 */
export async function printSdFile(ctx: AppContext, reqIn: SdPrintRequest, source: Source) {
  const req = sdPrintRequestSchema.parse(reqIn);
  const remote = checkSdPath(req.path);
  if (!remote.toLowerCase().endsWith(".3mf")) throw httpError(400, "只支持已切片的 .3mf（.gcode 文件请在打印机屏幕上启动）");
  const h = ctx.printers.get(req.printerId);
  assertIdle(h);
  const local = await fetchSdFile(ctx, h, remote);
  const info = analyze3mf(fs.readFileSync(local));
  if (!info.sliced) throw httpError(422, `${remote} 未切片（没有 G-code），无法直接打印`);
  const { plate, mapping, summary } = mapFilaments(h, info, req);
  const file = path.posix.basename(remote);
  const dir = path.posix.dirname(remote);
  const name = file.replace(/(\.gcode)?\.3mf$/i, "");
  const res = await h.printer.startProject({
    file,
    dir: dir === "/" ? "/" : `${dir}/`,
    plate: plate.index,
    ams_mapping: mapping,
    md5: plate.gcodeMd5,
    bed_type: req.bedType,
    bed_leveling: req.bedLeveling,
    flow_cali: req.flowCali,
    vibration_cali: req.vibrationCali,
    layer_inspect: req.layerInspect,
    timelapse: req.timelapse,
    use_ams: req.useAms,
    subtask_name: name,
  });
  if (res.result && res.result !== "success") {
    throw httpError(502, `打印机拒绝了打印指令：${res.reason ?? res.result}`, { details: res });
  }
  const row = ctx.db.insertPrint({
    printer_id: h.config.id,
    slice_id: null,
    model_id: null,
    file_name: file,
    subtask_name: name,
    params: JSON.stringify({ ...req, plate: plate.index, amsMapping: mapping, summary, sdPath: remote }),
    status: "started",
    progress: 0,
    started_at: new Date().toISOString(),
    finished_at: null,
    est_seconds: plate.predictionSeconds ?? null,
    weight_grams: plate.weightGrams ?? null,
    thumbnail: null,
    note: `SD 卡文件 ${remote}`,
    source,
  });
  ctx.db.addEvent(h.config.id, "print:start", { printId: row.id, file: remote, mapping, source });
  return { print: row, response: res, summary, plate, printer: h };
}

export function publicPrint(p: PrintRow) {
  return {
    id: p.id,
    printerId: p.printer_id,
    sliceId: p.slice_id,
    modelId: p.model_id,
    fileName: p.file_name,
    name: p.subtask_name,
    params: JSON.parse(p.params),
    status: p.status,
    progress: p.progress,
    startedAt: p.started_at,
    finishedAt: p.finished_at,
    estSeconds: p.est_seconds,
    weightGrams: p.weight_grams,
    thumbnail: p.thumbnail,
    note: p.note,
    source: p.source ?? (JSON.parse(p.params)?.source === "external" ? "external" : "web"),
  };
}
