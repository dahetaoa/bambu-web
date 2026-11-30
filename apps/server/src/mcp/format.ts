/** Plain-text renderings for MCP tool results: short, scannable, IDs up front. */
import { collectTrays, GCODE_STATE_TEXT, STAGE_TEXT, SPEED_LEVEL_TEXT, hmsCode, type PrinterStatus } from "@bambu-web/core";
import type { ModelRow, PrintRow, SliceRow } from "../db.js";
import type { PrinterHandle } from "../printer-manager.js";
import { formatDuration } from "../util.js";

const n = (v: unknown, digits = 0) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—");

export function formatPrinterLine(h: PrinterHandle): string {
  const c = h.printer.connectionInfo;
  return `${h.config.id} — ${h.config.name} (${h.model}, ${h.config.host}) · MQTT ${c.state}${c.lastError ? ` (${c.lastError})` : ""}`;
}

export function formatStatus(h: PrinterHandle): string {
  const s: PrinterStatus = h.printer.cachedStatus;
  const lines = [`## ${h.config.name} (${h.config.id}, ${h.model})`];
  const conn = h.printer.connectionInfo;
  if (conn.state !== "connected") lines.push(`连接：${conn.state}${conn.lastError ? ` — ${conn.lastError}` : ""}`);
  if (!s || Object.keys(s).length === 0) {
    lines.push("尚未收到状态上报（打印机可能离线）。");
    return lines.join("\n");
  }
  const age = h.printer.statusAge;
  const state = s.gcode_state ?? "UNKNOWN";
  lines.push(`状态：${GCODE_STATE_TEXT[state] ?? state} (${state})${age !== null && age > 60_000 ? ` · 数据已 ${Math.round(age / 1000)} 秒未更新` : ""}`);
  if (["RUNNING", "PAUSE", "PREPARE"].includes(state)) {
    lines.push(`任务：${s.subtask_name ?? "—"} · 进度 ${s.mc_percent ?? 0}% · 剩余 ${s.mc_remaining_time ? formatDuration(s.mc_remaining_time * 60) : "—"} · 层 ${s.layer_num ?? "—"}/${s.total_layer_num ?? "—"}`);
    if (s.stg_cur !== undefined) lines.push(`阶段：${STAGE_TEXT[s.stg_cur] ?? s.stg_cur}`);
  }
  lines.push(`温度：喷嘴 ${n(s.nozzle_temper)}/${n(s.nozzle_target_temper)}°C · 热床 ${n(s.bed_temper)}/${n(s.bed_target_temper)}°C`);
  const extra: string[] = [];
  if (s.spd_lvl !== undefined) extra.push(`速度 ${SPEED_LEVEL_TEXT[s.spd_lvl] ?? s.spd_lvl}`);
  const light = s.lights_report?.find((l) => l.node === "chamber_light");
  if (light) extra.push(`灯 ${light.mode === "on" ? "开" : "关"}`);
  if (s.ipcam?.timelapse) extra.push(`延时摄影 ${s.ipcam.timelapse === "enable" ? "开" : "关"}`);
  if (s.nozzle_diameter) extra.push(`喷嘴 ${s.nozzle_diameter}mm ${s.nozzle_type ?? ""}`.trim());
  if (s.wifi_signal) extra.push(`Wi-Fi ${s.wifi_signal}`);
  if (extra.length) lines.push(extra.join(" · "));
  if (s.print_error) lines.push(`打印错误码：${s.print_error}`);
  if (s.hms?.length) lines.push(`HMS 警告：${s.hms.map((e) => hmsCode(e.attr, e.code)).join(", ")}`);

  const trays = collectTrays(s);
  if (trays.length) {
    const active = s.ams?.tray_now;
    lines.push("料盘（tray 编号用于 load_filament / ams_mapping）：");
    for (const t of trays) {
      const where = t.source === "external" ? "外挂" : `AMS${t.amsId + 1}-${t.trayId + 1}`;
      const on = active !== undefined && String(t.globalIndex) === String(active) ? " ← 当前" : "";
      lines.push(`- tray ${t.globalIndex} (${where})：${t.type || "空"}${t.color ? ` ${t.color}` : ""}${t.trayInfoIdx ? ` [${t.trayInfoIdx}]` : ""}${t.remainPercent !== undefined && t.remainPercent >= 0 ? ` 余 ${t.remainPercent}%` : ""}${on}`);
    }
  }
  return lines.join("\n");
}

export function formatModel(m: ModelRow): string {
  const meta = m.meta ? JSON.parse(m.meta) : null;
  const bits = [`${m.ext}`, `${(m.size / 1024 / 1024).toFixed(2)} MB`];
  if (meta?.importUnit) bits.push(`单位 ${meta.importUnit}`);
  if (meta?.sliced) bits.push("已切片 3MF");
  if (meta?.plates) bits.push(`${meta.plates} 个板`);
  return `${m.id} — ${m.name} (${bits.join(", ")}) · ${m.created_at.slice(0, 16).replace("T", " ")}`;
}

interface SliceInfo {
  notes?: string[];
  plates: Array<{ index: number; predictionSeconds?: number; weightGrams?: number; hasGcode: boolean; gcodeMd5?: string; filaments: Array<{ position: number; type: string; color: string; usedGrams?: number }>; objects: Array<{ id: number; name: string }> }>;
}

export function formatSlice(s: SliceRow, queuePosition = -1): string {
  const settings = JSON.parse(s.settings);
  const head = `切片 ${s.id} — ${s.status}${s.status === "queued" && queuePosition > 0 ? `（前面还有 ${queuePosition} 个任务）` : ""}`;
  const lines = [head, `模型 ${s.model_id} · ${[settings.machine, settings.process ?? (settings.templateSliceId || settings.templateModelId ? "模板设置" : "3MF 自带设置")].filter(Boolean).join(" · ")}`];
  if (settings.filaments?.length) lines.push(`耗材：${settings.filaments.join(", ")}`);
  if (settings.overrides && Object.keys(settings.overrides).length) lines.push(`overrides：${JSON.stringify(settings.overrides)}`);
  if (s.status === "failed") lines.push(`错误：${s.error}`);
  if (s.status === "done" && s.info) {
    const info = JSON.parse(s.info) as SliceInfo;
    for (const p of info.plates.filter((x) => x.hasGcode)) {
      const fil = p.filaments.map((f) => `#${f.position + 1} ${f.type} ${f.color}${f.usedGrams ? ` ${f.usedGrams}g` : ""}`).join(", ");
      lines.push(`板 ${p.index}：约 ${p.predictionSeconds ? formatDuration(p.predictionSeconds) : "?"} · ${p.weightGrams ?? "?"} g · 耗材 ${fil || "—"} · ${p.objects.length} 个对象`);
    }
    const notes = info.notes ?? [];
    if (notes.length) lines.push(`切片提示：\n${notes.map((l) => `- ${l}`).join("\n")}`);
  }
  return lines.join("\n");
}

export function formatPrint(p: PrintRow): string {
  const src = p.source ? ` · 来源 ${p.source}` : "";
  return `${p.id} — ${p.subtask_name} · ${p.status} ${Math.round(p.progress)}% · 打印机 ${p.printer_id} · ${p.started_at.slice(0, 16).replace("T", " ")}${p.est_seconds ? ` · 预计 ${formatDuration(p.est_seconds)}` : ""}${p.weight_grams ? ` · ${p.weight_grams} g` : ""}${src}`;
}
