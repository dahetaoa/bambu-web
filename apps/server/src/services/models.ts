import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { analyze3mf, readZipEntries, extractZipEntry } from "@bambu-web/core";
import type { ModelRow, SliceRow } from "../db.js";
import { safeName } from "../util.js";
import { modelUnit } from "../model-units.js";
import { httpError, type AppContext } from "./context.js";

export const MODEL_EXTS = [".stl", ".obj", ".3mf", ".amf", ".gltf", ".glb", ".fbx"];
const ALLOWED = new Set(MODEL_EXTS);

export function checkModelName(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED.has(ext)) throw httpError(400, `不支持的格式 ${ext || "（无扩展名）"}，支持：${MODEL_EXTS.join(" ")}`);
  return ext;
}

/**
 * Store an uploaded model in the library (data/uploads/<id>/<filename>).
 * Identical content is de-duplicated by sha256; 3MF metadata and embedded
 * plate thumbnails are extracted once at upload time.
 */
export function ingestModel(ctx: AppContext, buf: Buffer, originalName: string): { model: ModelRow; duplicate: boolean } {
  const ext = checkModelName(originalName);
  const sha = createHash("sha256").update(buf).digest("hex");
  const existing = ctx.db.findModelBySha(sha);
  if (existing && fs.existsSync(existing.path)) return { model: existing, duplicate: true };

  const id = createHash("sha1").update(sha + Date.now()).digest("hex").slice(0, 16);
  const dir = path.join(ctx.cfg.uploadsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const filename = safeName(path.basename(originalName, ext)) + ext;
  const full = path.join(dir, filename);
  fs.writeFileSync(full, buf);

  let meta: Record<string, unknown> | null = null;
  if (ext === ".3mf") {
    try {
      const info = analyze3mf(buf);
      meta = { sliced: info.sliced, plates: info.plates.length, projectFilamentCount: info.projectFilamentCount, printerSettingsId: info.printerSettingsId, filamentColors: info.projectFilamentColors, filamentTypes: info.projectFilamentTypes };
      const entries = readZipEntries(buf);
      for (const [name, entry] of entries) {
        const m = name.match(/^Metadata\/(plate_\d+(?:_small)?)\.png$/);
        if (m) fs.writeFileSync(path.join(dir, `${m[1]}.png`), extractZipEntry(buf, entry));
      }
    } catch {
      /* unsliced/plain 3mf */
    }
  }
  const model = ctx.db.insertModel({ name: path.basename(originalName, ext), filename, ext, size: buf.length, sha256: sha, path: full, meta: meta ? JSON.stringify(meta) : null });
  return { model, duplicate: false };
}

export function requireModel(ctx: AppContext, id: string): ModelRow {
  const m = ctx.db.getModel(id);
  if (!m || !fs.existsSync(m.path)) throw httpError(404, `模型 ${id} 不存在`);
  return m;
}

export function deleteModel(ctx: AppContext, id: string) {
  const m = ctx.db.getModel(id);
  if (!m) throw httpError(404, "not found");
  fs.rmSync(path.dirname(m.path), { recursive: true, force: true });
  ctx.db.deleteModel(m.id);
}

export function publicModel(m: ModelRow) {
  const meta = m.meta ? JSON.parse(m.meta) : null;
  return { id: m.id, name: m.name, filename: m.filename, ext: m.ext, size: m.size, createdAt: m.created_at, meta, importUnit: modelUnit(m.ext, meta), fileUrl: `/api/models/${m.id}/file`, thumbnailUrl: m.ext === ".3mf" ? `/api/models/${m.id}/thumbnail` : null };
}

export function publicSlice(s: SliceRow) {
  return {
    id: s.id,
    modelId: s.model_id,
    printerId: s.printer_id,
    presetId: s.preset_id,
    settings: JSON.parse(s.settings),
    status: s.status,
    error: s.error,
    info: s.info ? JSON.parse(s.info) : null,
    log: s.log,
    source: s.source ?? "web",
    createdAt: s.created_at,
    finishedAt: s.finished_at,
    downloadUrl: s.output_path ? `/api/slices/${s.id}/file` : null,
    thumbnailUrl: s.output_path ? `/api/slices/${s.id}/thumbnail` : null,
  };
}
