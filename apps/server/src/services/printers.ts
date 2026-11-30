import type { PrinterHandle, PrinterManager } from "../printer-manager.js";
import type { Db } from "../db.js";
import { httpError } from "./context.js";

/**
 * Strict printer lookup for callers that name printers loosely (MCP):
 * exact id → exact name → case-insensitive id → case-insensitive name.
 * Omitted ref is only allowed when exactly one printer is configured —
 * unlike the REST default-to-first, an AI must never hit the wrong machine.
 */
export function resolvePrinter(printers: PrinterManager, ref?: string): PrinterHandle {
  const all = printers.all();
  if (all.length === 0) throw httpError(404, "尚未配置打印机（服务端会通过局域网自动发现，需先在 printers.json 中保存访问码）");
  const describe = (hs: PrinterHandle[]) => hs.map((h) => `${h.config.id} (${h.config.name}, ${h.model})`).join("; ");
  if (!ref) {
    if (all.length === 1) return all[0];
    throw httpError(400, `配置了多台打印机，请用 printer 参数指定：${describe(all)}`);
  }
  const lower = ref.toLowerCase();
  const tiers = [
    all.filter((h) => h.config.id === ref),
    all.filter((h) => h.config.name === ref),
    all.filter((h) => h.config.id.toLowerCase() === lower),
    all.filter((h) => (h.config.name ?? "").toLowerCase() === lower),
  ];
  const matched = tiers.find((t) => t.length > 0);
  if (!matched) throw httpError(404, `未找到打印机 '${ref}'。已配置：${describe(all)}`);
  if (matched.length > 1) throw httpError(400, `'${ref}' 匹配到多台打印机：${describe(matched)}，请使用精确 ID`);
  return matched[0];
}

export type ControlAction = "pause" | "resume" | "stop";

export async function controlPrint(db: Db, h: PrinterHandle, action: ControlAction, source = "web") {
  const res = action === "pause" ? await h.printer.pause() : action === "resume" ? await h.printer.resume() : await h.printer.stopPrint();
  db.addEvent(h.config.id, `control:${action}`, { ...res, source });
  return res;
}

/** Commands that can brick settings or firmware state; everything else passes through. */
export const BLOCKED_GCODE = ["M112", "M502", "M500", "M501", "M997", "M999"];

export async function sendGcode(db: Db, h: PrinterHandle, gcode: string, source = "web") {
  for (const line of gcode.split(/\r?\n/)) {
    const word = line.trim().toUpperCase().split(/[\s;]/)[0];
    if (BLOCKED_GCODE.includes(word)) throw httpError(400, `G-code ${word} 已被禁止（${BLOCKED_GCODE.join(", ")}）`);
  }
  db.addEvent(h.config.id, "gcode", { gcode, source });
  return h.printer.sendGcode(gcode);
}

export const TEMP_LIMITS = { nozzle: 300, bed: 120 } as const;

export function setTemperature(db: Db, h: PrinterHandle, target: "nozzle" | "bed", celsius: number, source = "web") {
  const max = TEMP_LIMITS[target];
  if (!Number.isFinite(celsius) || celsius < 0 || celsius > max) throw httpError(400, `${target === "nozzle" ? "喷嘴" : "热床"}温度须在 0–${max}°C`);
  const t = Math.round(celsius);
  return sendGcode(db, h, target === "nozzle" ? `M104 S${t}` : `M140 S${t}`, source);
}

export function skipObjects(db: Db, h: PrinterHandle, ids: number[], source = "web") {
  if (ids.length === 0) throw httpError(400, "至少指定一个对象 ID");
  db.addEvent(h.config.id, "skip_objects", { ids, source });
  return h.printer.skipObjects(ids);
}
