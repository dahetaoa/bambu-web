import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { sliceFile, analyze3mf, presetById, BED_TYPES, readZipEntries, extractZipEntry, type SliceOptions, type ThreeMfInfo } from "@bambu-web/core";
import type { Db, SliceRow } from "./db.js";
import type { ServerConfig } from "./config.js";

export interface SliceRequest {
  modelId: string;
  printerId?: string;
  /** Machine profile name; optional when a template or the input 3MF supplies the machine */
  machine?: string;
  presetId?: string;
  process?: string;
  /** one profile name per project filament slot */
  filaments?: string[];
  overrides?: Record<string, string | number | boolean>;
  bedType?: string;
  plate?: number;
  arrange?: boolean;
  orient?: boolean;
  scale?: number;
  rotate?: number;
  repetitions?: number;
  importUnit?: string;
  trayGlobal?: number;
  /** Reuse the project settings of a finished slice / a library 3MF or .json (resolved to a path by the service) */
  templateSliceId?: string;
  templateModelId?: string;
}

export interface SliceInputs {
  input: string;
  /** resolved settings template path, if any */
  settings?: string;
  source?: string;
}

export interface SliceSummary {
  plates: Array<{
    index: number;
    predictionSeconds?: number;
    weightGrams?: number;
    filaments: Array<{ position: number; type: string; color: string; trayInfoIdx: string; usedGrams?: number; usedMeters?: number }>;
    objects: Array<{ id: number; name: string }>;
    hasGcode: boolean;
    gcodeMd5?: string;
    bedType?: string;
    printerModelId?: string;
  }>;
  projectFilamentCount: number;
  projectFilamentColors?: string[];
  projectFilamentTypes?: string[];
  sliced: boolean;
}

/** One slicing job at a time: the BambuStudio CLI is CPU-heavy and shares /tmp. */
export class SliceJobs extends EventEmitter {
  private queue: Promise<unknown> = Promise.resolve();
  /** ids waiting or running, in queue order */
  private pending: string[] = [];
  constructor(private cfg: ServerConfig, private db: Db) {
    super();
    this.setMaxListeners(100);
  }

  enqueue(req: SliceRequest, inputs: SliceInputs): SliceRow {
    const preset = req.presetId ? presetById(req.presetId) : undefined;
    if (req.presetId && !preset) throw Object.assign(new Error(`未知的场景预设 ${req.presetId}`), { status: 400 });
    const process = req.process ?? preset?.process;
    const is3mf = inputs.input.toLowerCase().endsWith(".3mf");
    if (!process && !inputs.settings && !is3mf) {
      throw Object.assign(new Error("网格模型需要指定 presetId、process 或 settings_template"), { status: 400 });
    }
    const overrides = { ...(preset?.overrides ?? {}), ...(req.overrides ?? {}) };
    // Bed type: web ids ("textured_plate") or CLI names ("Textured PEI Plate"). Unset: scenario presets
    // (web flow) default to textured PEI; raw profile slicing keeps the profile's / project's own plate.
    const bedKey = req.bedType ?? (preset ? "textured_plate" : undefined);
    const bed = bedKey ? BED_TYPES.find((b) => b.id === bedKey || b.cli === bedKey) : undefined;
    if (bedKey && !bed) throw Object.assign(new Error(`未知的打印板 ${bedKey}，可选：${BED_TYPES.map((b) => `${b.id} (${b.cli})`).join(", ")}`), { status: 400 });
    const settings = { ...req, process, overrides, bedType: bed?.id };
    const row = this.db.insertSlice({
      model_id: req.modelId,
      printer_id: req.printerId ?? null,
      preset_id: req.presetId ?? null,
      settings: JSON.stringify(settings),
      output_path: null,
      status: "queued",
      error: null,
      info: null,
      log: null,
      source: inputs.source ?? "web",
    });
    this.pending.push(row.id);
    this.queue = this.queue
      .then(() => this.run(row.id, inputs, settings, bed?.cli))
      .catch(() => {})
      .finally(() => {
        this.pending = this.pending.filter((id) => id !== row.id);
      });
    return row;
  }

  /** 0 = running now, n = n jobs ahead; -1 = not queued */
  position(id: string): number {
    return this.pending.indexOf(id);
  }

  private async run(id: string, inputs: SliceInputs, s: SliceRequest & { process?: string; overrides: Record<string, unknown> }, bedCli?: string) {
    this.db.updateSlice(id, { status: "running" });
    this.emit("job", { id, status: "running" });
    const outDir = path.join(this.cfg.slicesDir, id);
    fs.mkdirSync(outDir, { recursive: true });
    const output = path.join(outDir, `${path.basename(inputs.input).replace(/\.[^.]+$/, "")}.3mf`);
    try {
      const opts: SliceOptions = {
        input: inputs.input,
        output,
        settings: inputs.settings,
        machine: s.machine,
        process: s.process,
        filaments: s.filaments,
        overrides: s.overrides,
        plate: s.plate ?? 0,
        arrange: s.arrange,
        orient: s.orient,
        scale: s.scale,
        rotate: s.rotate,
        repetitions: s.repetitions,
        bed_type: bedCli,
        cli: this.cfg.slicerCli,
        timeoutMs: 20 * 60 * 1000,
      };
      const res = await sliceFile(opts);
      const info = analyze3mf(fs.readFileSync(res.outputPath));
      extractThumbnails(res.outputPath, outDir);
      this.db.updateSlice(id, {
        status: "done",
        output_path: res.outputPath,
        info: JSON.stringify({ ...summarize(info), notes: res.notes }),
        log: [...res.notes, res.logTail].join("\n"),
        finished_at: new Date().toISOString(),
      });
      this.emit("job", { id, status: "done" });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.db.updateSlice(id, { status: "failed", error: message, finished_at: new Date().toISOString() });
      this.emit("job", { id, status: "failed", error: message });
    }
  }
}

export function summarize(info: ThreeMfInfo): SliceSummary {
  return {
    plates: info.plates.map((p) => ({
      index: p.index,
      predictionSeconds: p.predictionSeconds,
      weightGrams: p.weightGrams,
      filaments: p.filaments.map((f) => ({ position: f.position, type: f.type, color: f.color, trayInfoIdx: f.trayInfoIdx, usedGrams: f.usedG, usedMeters: f.usedM })),
      objects: p.objects.map((o) => ({ id: o.id, name: o.name })),
      hasGcode: p.hasGcode,
      gcodeMd5: p.gcodeMd5,
      bedType: p.bedType,
      printerModelId: p.printerModelId,
    })),
    projectFilamentCount: info.projectFilamentCount,
    projectFilamentColors: info.projectFilamentColors,
    projectFilamentTypes: info.projectFilamentTypes,
    sliced: info.sliced,
  };
}

/** Pull Metadata/plate_N.png thumbnails out of a sliced 3MF next to it. */
export function extractThumbnails(threeMf: string, outDir: string) {
  try {
    const buf = fs.readFileSync(threeMf);
    const entries = readZipEntries(buf);
    for (const [name, entry] of entries) {
      const m = name.match(/^Metadata\/(plate_\d+(?:_small)?|top_\d+|pick_\d+)\.png$/);
      if (m) fs.writeFileSync(path.join(outDir, `${m[1]}.png`), extractZipEntry(buf, entry));
    }
  } catch {
    /* thumbnails are optional */
  }
}
