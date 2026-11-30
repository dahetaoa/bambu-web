import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BambuPrinter, P1Camera, PrinterFtp, resolveModel, type PrinterConfig, type PrinterStatus, type ConnectionInfo } from "@bambu-web/core";
import type { ServerConfig } from "./config.js";
import type { Db } from "./db.js";
import { savePrinters } from "./config.js";
import { discoveredConfig, type DiscoveredPrinter } from "./discovery.js";

export interface PrinterHandle {
  config: PrinterConfig;
  model: string;
  printer: BambuPrinter;
  camera: P1Camera;
  ftp: PrinterFtp;
}

export interface PrinterSummary {
  id: string;
  name: string;
  host: string;
  serialNumber: string;
  model: string;
  connection: ConnectionInfo;
  statusAgeMs: number | null;
  camera: { state: string; fps: number; viewers: number; lastError?: string };
}

/**
 * Owns one BambuPrinter/P1Camera/PrinterFtp trio per configured printer and
 * re-broadcasts their events for the WebSocket layer. Also tracks the print
 * job lifecycle (start/finish/fail) into the history DB.
 */
export class PrinterManager extends EventEmitter {
  private handles = new Map<string, PrinterHandle>();

  constructor(private cfg: ServerConfig, private db: Db) {
    super();
    this.setMaxListeners(100);
    for (const p of cfg.printers) this.add(p);
  }

  all(): PrinterHandle[] {
    return [...this.handles.values()];
  }

  list(): PrinterSummary[] {
    return [...this.handles.values()].map((h) => this.summary(h));
  }

  summary(h: PrinterHandle): PrinterSummary {
    return {
      id: h.config.id,
      name: h.config.name,
      host: h.config.host,
      serialNumber: h.config.serialNumber,
      model: h.model,
      connection: h.printer.connectionInfo,
      statusAgeMs: h.printer.statusAge,
      camera: { state: h.camera.state, fps: Math.round(h.camera.fps * 10) / 10, viewers: h.camera.subscriberCount, lastError: h.camera.lastError },
    };
  }

  get(id?: string): PrinterHandle {
    if (!id || id === "default") {
      const first = this.handles.values().next().value as PrinterHandle | undefined;
      if (!first) throw Object.assign(new Error("尚未配置打印机"), { status: 404 });
      return first;
    }
    const h = this.handles.get(id);
    if (!h) throw Object.assign(new Error(`未找到打印机 ${id}`), { status: 404 });
    return h;
  }

  add(config: PrinterConfig): PrinterHandle {
    const model = resolveModel(config) ?? "unknown";
    const printer = this.cfg.mock ? createMockPrinter(config) : new BambuPrinter(config);
    const camera = new P1Camera({ host: config.host, accessCode: config.accessCode, lingerMs: 60_000 });
    const ftp = this.cfg.mock ? createMockFtp(path.join(this.cfg.dataDir, "mock-sd", config.id)) : new PrinterFtp(config.host, config.accessCode);
    const handle: PrinterHandle = { config, model, printer, camera, ftp };
    this.handles.set(config.id, handle);

    printer.on("status", (status, delta) => {
      this.emit("status", config.id, status, delta);
      this.trackJob(handle, status);
    });
    printer.on("connection", (info) => {
      this.emit("connection", config.id, info);
      this.db.addEvent(config.id, `connection:${info.state}`, info.lastError ? { error: info.lastError } : undefined);
    });
    printer.on("log", (line) => console.log(`[${config.id}] ${line}`));
    camera.on("state", (state, err) => this.emit("camera", config.id, { state, error: err }));
    printer.start();
    return handle;
  }

  remove(id: string) {
    const h = this.handles.get(id);
    if (!h) return;
    h.printer.removeAllListeners();
    h.camera.removeAllListeners();
    h.printer.stop();
    h.camera.disconnect();
    this.handles.delete(id);
  }

  discover(device: DiscoveredPrinter) {
    const config = discoveredConfig(this.cfg.printers, device);
    if (!config) return;
    const existing = this.cfg.printers.find((p) => p.id === config.id);
    const updated = existing
      ? this.cfg.printers.map((p) => p.id === config.id ? config : p)
      : [...this.cfg.printers, config];
    savePrinters(this.cfg, updated);
    this.remove(config.id);
    this.add(config);
    this.emit("printers", this.list());
    this.db.addEvent(config.id, existing ? "discovery:ip_changed" : "discovery:added", {
      host: config.host, previousHost: existing?.host,
    });
    console.log(`[discovery] ${existing ? "updated" : "added"} ${config.id}: ${config.host}`);
  }

  stopAll() {
    for (const h of this.handles.values()) {
      h.printer.stop();
      h.camera.disconnect();
    }
  }

  // ---- job tracking --------------------------------------------------------

  private lastState = new Map<string, string>();

  private trackJob(h: PrinterHandle, status: PrinterStatus) {
    const state = status.gcode_state;
    if (!state) return;
    const prev = this.lastState.get(h.config.id);
    this.lastState.set(h.config.id, state);
    const active = this.db.activePrint(h.config.id);

    if (active) {
      const progress = typeof status.mc_percent === "number" ? status.mc_percent : active.progress;
      if (state === "RUNNING" || state === "PREPARE" || state === "PAUSE") {
        if (active.status !== "running" || progress !== active.progress) {
          this.db.updatePrint(active.id, { status: "running", progress });
        }
      } else if (state === "FINISH") {
        this.db.updatePrint(active.id, { status: "finished", progress: 100, finished_at: new Date().toISOString() });
        this.emit("job", h.config.id, { id: active.id, status: "finished" });
      } else if (state === "FAILED") {
        this.db.updatePrint(active.id, { status: "failed", progress, finished_at: new Date().toISOString(), note: status.print_error ? `print_error=${status.print_error}` : null });
        this.emit("job", h.config.id, { id: active.id, status: "failed" });
      } else if (state === "IDLE" && prev && prev !== "IDLE") {
        // stopped by user or finished while we were disconnected
        this.db.updatePrint(active.id, { status: progress >= 99 ? "finished" : "stopped", finished_at: new Date().toISOString() });
        this.emit("job", h.config.id, { id: active.id, status: "stopped" });
      }
    } else if ((state === "RUNNING" || state === "PREPARE") && status.subtask_name && prev !== undefined && prev !== state) {
      // A print we did not start (Bambu Studio / SD card) — record it so history stays complete.
      this.db.insertPrint({
        printer_id: h.config.id,
        slice_id: null,
        model_id: null,
        file_name: status.gcode_file ?? status.subtask_name,
        subtask_name: status.subtask_name,
        params: JSON.stringify({ source: "external" }),
        status: "running",
        progress: status.mc_percent ?? 0,
        started_at: new Date().toISOString(),
        finished_at: null,
        est_seconds: typeof status.mc_remaining_time === "number" ? status.mc_remaining_time * 60 : null,
        weight_grams: null,
        thumbnail: null,
        note: "外部发起（Bambu Studio / SD 卡）",
        source: "external",
      });
    }
  }
}

// ---- mock printer for UI development without touching a real machine --------

/** MOCK mode SD card: a local directory, so upload → print flows work end to end offline. */
function createMockFtp(root: string): PrinterFtp {
  fs.mkdirSync(root, { recursive: true });
  const local = (remote: string) => {
    const p = path.join(root, path.posix.normalize(remote));
    if (!p.startsWith(root)) throw Object.assign(new Error("非法路径"), { status: 400 });
    return p;
  };
  const mock = {
    async list(remote = "/") {
      const dir = local(remote);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir, { withFileTypes: true }).map((e) => {
        const st = fs.statSync(path.join(dir, e.name));
        return { name: e.name, size: st.size, date: st.mtime.toISOString(), type: e.isDirectory() ? ("directory" as const) : ("file" as const) };
      });
    },
    async upload(from: string, remote: string) {
      fs.mkdirSync(path.dirname(local(remote)), { recursive: true });
      fs.copyFileSync(from, local(remote));
    },
    async download(remote: string, to: string) {
      fs.copyFileSync(local(remote), to);
    },
    async remove(remote: string) {
      fs.rmSync(local(remote));
    },
    async size(remote: string) {
      return fs.statSync(local(remote)).size;
    },
  };
  return mock as unknown as PrinterFtp;
}

function createMockPrinter(config: PrinterConfig): BambuPrinter {
  const printer = new BambuPrinter(config);
  const samplePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "mock", "status.json");
  let status: PrinterStatus = fs.existsSync(samplePath) ? JSON.parse(fs.readFileSync(samplePath, "utf8")) : defaultMockStatus();
  const self = printer as unknown as { status: PrinterStatus; statusAt: number; info: ConnectionInfo; emit: BambuPrinter["emit"] };

  printer.start = () => {
    self.info = { state: "connected", since: new Date().toISOString(), attempts: 0 };
    printer.emit("connection", { ...self.info });
    const tick = () => {
      if (status.gcode_state === "RUNNING") {
        status = {
          ...status,
          mc_percent: Math.min(100, (status.mc_percent ?? 0) + 1),
          mc_remaining_time: Math.max(0, (status.mc_remaining_time ?? 0) - 1),
          layer_num: Math.min(status.total_layer_num ?? 0, (status.layer_num ?? 0) + 1),
          nozzle_temper: 219 + Math.random() * 2,
          bed_temper: 54.5 + Math.random(),
        };
        if (status.mc_percent === 100) status = { ...status, gcode_state: "FINISH" };
      }
      self.status = status;
      self.statusAt = Date.now();
      printer.emit("status", status, status as Record<string, unknown>);
    };
    tick();
    setInterval(tick, 2000).unref();
  };
  printer.stop = () => {};
  Object.defineProperty(printer, "isConnected", { get: () => true });
  printer.sendCommand = async (command, params = {}) => {
    console.log(`[mock ${config.id}] ${command}`, JSON.stringify(params));
    const [, cmd] = command.split(".");
    if (cmd === "ledctrl") {
      status = { ...status, lights_report: [{ node: String(params.led_node), mode: String(params.led_mode) }] };
    } else if (cmd === "ipcam_timelapse") {
      status = { ...status, ipcam: { ...status.ipcam, timelapse: params.control === "enable" ? "enable" : "disable" } };
    } else if (cmd === "ipcam_record_set") {
      status = { ...status, ipcam: { ...status.ipcam, ipcam_record: params.control === "enable" ? "enable" : "disable" } };
    } else if (cmd === "print_speed") {
      status = { ...status, spd_lvl: Number(params.param) };
    } else if (cmd === "pause") status = { ...status, gcode_state: "PAUSE" };
    else if (cmd === "resume") status = { ...status, gcode_state: "RUNNING" };
    else if (cmd === "stop") status = { ...status, gcode_state: "IDLE", mc_percent: 0, subtask_name: "" };
    else if (cmd === "project_file") status = { ...status, gcode_state: "RUNNING", mc_percent: 0, mc_remaining_time: 95, layer_num: 0, total_layer_num: 180, subtask_name: String(params.subtask_name) };
    else if (cmd === "ams_filament_setting") {
      const ams = status.ams?.ams?.map((u) => (Number(u.id) !== params.ams_id ? u : { ...u, tray: u.tray?.map((t) => (Number(t.id) !== params.tray_id ? t : { ...t, tray_type: String(params.tray_type), tray_color: String(params.tray_color), tray_info_idx: String(params.tray_info_idx), nozzle_temp_min: String(params.nozzle_temp_min), nozzle_temp_max: String(params.nozzle_temp_max) })) }));
      status = { ...status, ams: { ...status.ams, ams } };
    }
    return { command, sequence_id: "0", result: "success" };
  };
  return printer;
}

function defaultMockStatus(): PrinterStatus {
  return {
    gcode_state: "RUNNING",
    mc_percent: 37,
    mc_remaining_time: 84,
    layer_num: 66,
    total_layer_num: 180,
    subtask_name: "phone_stand_v3",
    gcode_file: "phone_stand_v3.gcode.3mf",
    stg_cur: 0,
    nozzle_temper: 220,
    nozzle_target_temper: 220,
    bed_temper: 55,
    bed_target_temper: 55,
    chamber_temper: 31,
    cooling_fan_speed: "15",
    big_fan1_speed: "10",
    big_fan2_speed: "0",
    heatbreak_fan_speed: "15",
    spd_lvl: 2,
    spd_mag: 100,
    wifi_signal: "-52dBm",
    nozzle_diameter: "0.4",
    nozzle_type: "stainless_steel",
    sdcard: true,
    print_error: 0,
    hms: [],
    lights_report: [{ node: "chamber_light", mode: "on" }],
    ipcam: { ipcam_dev: "1", ipcam_record: "enable", timelapse: "disable", resolution: "720p", mode_bits: 3 },
    xcam: { first_layer_inspector: true, spaghetti_detector: true, print_halt: true, halt_print_sensitivity: "medium", buildplate_marker_detector: true },
    ams: {
      ams_exist_bits: "1",
      tray_exist_bits: "f",
      tray_now: "1",
      tray_tar: "1",
      version: 1,
      ams: [
        {
          id: "0",
          humidity: "3",
          temp: "28.6",
          tray: [
            { id: "0", tray_type: "PLA", tray_sub_brands: "PLA Basic", tray_color: "FFFFFFFF", tray_info_idx: "GFA00", remain: 72, nozzle_temp_min: "190", nozzle_temp_max: "240", k: 0.02 },
            { id: "1", tray_type: "PLA", tray_sub_brands: "PLA Matte", tray_color: "000000FF", tray_info_idx: "GFA01", remain: 45, nozzle_temp_min: "190", nozzle_temp_max: "240", k: 0.024 },
            { id: "2", tray_type: "PETG", tray_sub_brands: "PETG HF", tray_color: "5B7C99FF", tray_info_idx: "GFG02", remain: 90, nozzle_temp_min: "230", nozzle_temp_max: "260", k: 0.04 },
            { id: "3", tray_type: "", tray_color: "00000000", tray_info_idx: "", remain: -1 },
          ],
        },
      ],
    },
    vt_tray: { id: "254", tray_type: "TPU", tray_color: "C8A96EFF", tray_info_idx: "GFU01", nozzle_temp_min: "220", nozzle_temp_max: "240" },
  };
}
