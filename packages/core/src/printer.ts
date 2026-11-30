import * as mqtt from "mqtt";
import * as net from "node:net";
import { EventEmitter } from "node:events";
import type { PrinterConfig, PrinterStatus, ConnectionInfo, ConnectionState } from "./types.js";
import { isH2Series } from "./models.js";

/**
 * Persistent MQTT session to one printer with fan-out to any number of
 * in-process subscribers. The web server is the *single* owner of the
 * printer's scarce LAN MQTT slot (P1/A1 allow ~1 client), so this class:
 *   - keeps one connection alive and merges every report into a status view,
 *   - matches command responses by sequence_id,
 *   - reconnects with backoff (never a tight loop — a tight loop fights
 *     Bambu Studio for the slot forever),
 *   - distinguishes "busy" (TCP ok, no CONNACK) from "unreachable".
 */

export interface CommandOptions {
  /** Wait for the printer to echo `sequence_id` back (default true). */
  waitForResponse?: boolean;
  timeoutMs?: number;
}

export interface CommandResult {
  command: string;
  sequence_id?: string;
  result?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface ProjectFileOptions {
  /** File name on the printer (e.g. "part_sliced.3mf") */
  file: string;
  /** Remote directory; defaults to /cache/ (P1/X1/A1) or / (H2) */
  dir?: string;
  plate?: number;
  ams_mapping: number[];
  md5?: string;
  bed_type?: string;
  bed_leveling?: boolean;
  flow_cali?: boolean;
  vibration_cali?: boolean;
  layer_inspect?: boolean;
  timelapse?: boolean;
  use_ams?: boolean;
  subtask_name?: string;
}

export interface FilamentSettingOptions {
  ams_id: number;
  tray_id: number;
  tray_info_idx: string;
  tray_type: string;
  /** "RRGGBBAA" or "#RRGGBB" */
  tray_color: string;
  nozzle_temp_min: number;
  nozzle_temp_max: number;
  setting_id?: string;
  tray_id_name?: string;
}

const RETRY_STEPS_MS = [3000, 8000, 20000, 45000, 60000];

export declare interface BambuPrinter {
  on(event: "status", listener: (status: PrinterStatus, delta: Record<string, unknown>) => void): this;
  on(event: "message", listener: (topic: string, payload: Record<string, unknown>) => void): this;
  on(event: "connection", listener: (info: ConnectionInfo) => void): this;
  on(event: "log", listener: (line: string) => void): this;
  emit(event: "status", status: PrinterStatus, delta: Record<string, unknown>): boolean;
  emit(event: "message", topic: string, payload: Record<string, unknown>): boolean;
  emit(event: "connection", info: ConnectionInfo): boolean;
  emit(event: "log", line: string): boolean;
}

export class BambuPrinter extends EventEmitter {
  readonly config: PrinterConfig;
  private client: mqtt.MqttClient | null = null;
  private sequenceId = 1;
  private status: PrinterStatus = {};
  private statusAt = 0;
  private info: ConnectionInfo = { state: "idle", since: new Date().toISOString(), attempts: 0 };
  private retryTimer: NodeJS.Timeout | null = null;
  private wantConnected = false;
  private connecting: Promise<void> | null = null;
  private pushallTimer: NodeJS.Timeout | null = null;

  constructor(config: PrinterConfig) {
    super();
    this.setMaxListeners(100);
    this.config = config;
  }

  get connectionInfo(): ConnectionInfo {
    return { ...this.info };
  }
  get isConnected(): boolean {
    return this.info.state === "connected" && !!this.client;
  }
  get cachedStatus(): PrinterStatus {
    return this.status;
  }
  get statusAge(): number | null {
    return this.statusAt ? Date.now() - this.statusAt : null;
  }
  get isH2(): boolean {
    return isH2Series(this.config.model, this.config.serialNumber);
  }

  // ---- lifecycle ----------------------------------------------------------

  /** Start and keep the session alive until stop() is called. */
  start(): void {
    this.wantConnected = true;
    void this.connectOnce().catch(() => {});
  }

  stop(): void {
    this.wantConnected = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.teardown();
    this.setState("idle");
  }

  /** Force a reconnect attempt now (e.g. user pressed "retry"). */
  reconnectNow(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.info.attempts = 0;
    this.wantConnected = true;
    return this.connectOnce();
  }

  private setState(state: ConnectionState, lastError?: string, nextRetryAt?: string) {
    const changed = state !== this.info.state || lastError !== this.info.lastError;
    this.info = {
      state,
      since: changed ? new Date().toISOString() : this.info.since,
      attempts: this.info.attempts,
      lastError,
      nextRetryAt,
    };
    if (changed) this.emit("connection", this.connectionInfo);
  }

  private teardown() {
    if (this.pushallTimer) clearInterval(this.pushallTimer);
    this.pushallTimer = null;
    if (this.client) {
      try {
        this.client.removeAllListeners();
        // MQTT/TLS can emit a final error after end(true), including a
        // pending CONNACK timeout. Keep the retired client safe to drain.
        this.client.on("error", () => {});
        this.client.end(true);
      } catch {}
      this.client = null;
    }
  }

  private scheduleRetry(err: Error) {
    if (!this.wantConnected) return;
    const step = RETRY_STEPS_MS[Math.min(this.info.attempts, RETRY_STEPS_MS.length - 1)];
    const at = new Date(Date.now() + step).toISOString();
    this.emit("log", `retry in ${Math.round(step / 1000)}s: ${err.message}`);
    this.setState(this.info.state, err.message, at);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connectOnce().catch(() => {});
    }, step);
  }

  private connectOnce(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.isConnected) return Promise.resolve();
    this.connecting = this.doConnect()
      .then(() => {
        this.info.attempts = 0;
        this.setState("connected");
        // Ask for a full snapshot right away, then periodically (P1 pushes
        // deltas only; a slow pushall keeps late subscribers accurate).
        void this.pushAll().catch(() => {});
        this.pushallTimer = setInterval(() => void this.pushAll().catch(() => {}), 5 * 60 * 1000);
        this.pushallTimer.unref?.();
      })
      .catch(async (err: Error) => {
        this.info.attempts++;
        const diagnosed = await this.diagnose(err);
        this.setState(diagnosed.state, diagnosed.message);
        this.scheduleRetry(diagnosed);
        throw diagnosed;
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  private doConnect(): Promise<void> {
    this.teardown();
    this.setState("connecting");
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(overall);
        this.teardown();
        reject(err);
      };
      const overall = setTimeout(() => fail(new Error("connack timeout")), 15000);

      const client = mqtt.connect({
        host: this.config.host,
        port: 8883,
        protocol: "mqtts",
        username: "bblp",
        password: this.config.accessCode,
        rejectUnauthorized: false,
        reconnectPeriod: 0,
        connectTimeout: 10000,
        keepalive: 30,
        clientId: `bambu-web-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      });
      this.client = client;

      client.on("connect", () => {
        client.subscribe(`device/${this.config.serialNumber}/report`, (err) => {
          if (err) return fail(err);
          if (settled) return;
          settled = true;
          clearTimeout(overall);
          this.emit("log", `connected to ${this.config.host}`);
          resolve();
        });
      });
      client.on("message", (topic, payload) => this.handleMessage(topic, payload));
      client.on("error", (err) => {
        if (!settled) return fail(err);
        this.emit("log", `mqtt error: ${err.message}`);
      });
      client.on("close", () => {
        if (!settled) return fail(new Error("connection closed before MQTT handshake completed"));
        // Established session dropped (kicked by another client, printer reboot, wifi...)
        this.emit("log", "mqtt session closed");
        this.teardown();
        this.setState("connecting", "session closed");
        this.scheduleRetry(new Error("session closed by printer"));
      });
    });
  }

  private async diagnose(err: Error): Promise<Error & { state: ConnectionState }> {
    const msg = err.message || String(err);
    const mk = (state: ConnectionState, text: string) => Object.assign(new Error(text), { state });
    if (/not authorized|bad user name or password|identifier rejected/i.test(msg)) {
      return mk("unauthorized", "打印机拒绝了访问码，请核对屏幕上的 LAN 访问码");
    }
    if (msg.includes("ECONNREFUSED")) {
      return mk("error", `${this.config.host} 可达但拒绝 MQTT 连接（8883），请确认已开启局域网模式 / 开发者模式`);
    }
    if (/EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/.test(msg)) {
      return mk("unreachable", `无法连接 ${this.config.host}:8883，打印机可能离线或 IP 已变化`);
    }
    if (await this.probeTcp()) {
      return mk(
        "busy",
        "打印机在线但未完成 MQTT 握手：P1/A1 系列仅允许极少量局域网会话，通常是 Bambu Studio 设备页或其它客户端正占用；会自动重试",
      );
    }
    return mk("unreachable", `无法连接 ${this.config.host}:8883（${msg}）`);
  }

  private probeTcp(timeoutMs = 3000): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        try {
          socket.destroy();
        } catch {}
        resolve(ok);
      };
      const socket = net.connect({ host: this.config.host, port: 8883 });
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.setTimeout(timeoutMs, () => finish(false));
    });
  }

  // ---- inbound -------------------------------------------------------------

  private handleMessage(topic: string, payload: Buffer) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(payload.toString());
    } catch {
      return;
    }
    this.emit("message", topic, data);
    const print = (data.print ?? data.mc_print) as Record<string, unknown> | undefined;
    if (print && typeof print === "object") {
      // Command acknowledgements also arrive under `print` (with `command`);
      // they carry no state, skip merging those.
      if (typeof print.command === "string" && print.command !== "push_status") return;
      this.mergeStatus(print);
      this.statusAt = Date.now();
      this.emit("status", this.status, print);
    }
  }

  /**
   * P1 firmware pushes partial objects; nested containers that arrive are
   * complete for their level, so: shallow-merge the top level, and for the
   * known container objects merge one level deeper.
   */
  private mergeStatus(delta: Record<string, unknown>) {
    const next: PrinterStatus = { ...this.status };
    for (const [k, v] of Object.entries(delta)) {
      if (k === "sequence_id" || k === "command" || k === "msg" || k === "result" || k === "reason") continue;
      if (
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        (k === "ams" || k === "ipcam" || k === "xcam" || k === "upgrade_state" || k === "online" || k === "vt_tray" || k === "net" || k === "upload")
      ) {
        const prev = (next as Record<string, unknown>)[k];
        (next as Record<string, unknown>)[k] = { ...(prev && typeof prev === "object" ? (prev as object) : {}), ...(v as object) };
      } else {
        (next as Record<string, unknown>)[k] = v;
      }
    }
    this.status = next;
  }

  // ---- outbound ------------------------------------------------------------

  async sendCommand(command: string, params: Record<string, unknown> = {}, opts: CommandOptions = {}): Promise<CommandResult> {
    if (!this.isConnected || !this.client) {
      const info = this.connectionInfo;
      throw Object.assign(new Error(info.lastError || `打印机未连接（${info.state}）`), { code: "NOT_CONNECTED", info });
    }
    const client = this.client;
    const [type, cmd] = command.split(".");
    const sequenceId = String(this.sequenceId++);
    const topic = `device/${this.config.serialNumber}/request`;
    const message = { [type]: { sequence_id: sequenceId, command: cmd, ...params } };
    const wait = opts.waitForResponse !== false;
    const timeoutMs = opts.timeoutMs ?? 10000;

    return new Promise<CommandResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const onMessage = (_t: string, payload: Buffer) => {
        try {
          const response = JSON.parse(payload.toString());
          const body = response[type];
          if (body && String(body.sequence_id) === sequenceId && (body.command === cmd || body.command === undefined)) {
            client.removeListener("message", onMessage);
            if (timer) clearTimeout(timer);
            resolve({ command, ...body });
          }
        } catch {}
      };
      if (wait) client.on("message", onMessage);
      client.publish(topic, JSON.stringify(message), (err) => {
        if (err) {
          client.removeListener("message", onMessage);
          reject(err);
          return;
        }
        if (!wait) resolve({ command, sequence_id: sequenceId, result: "sent" });
      });
      if (wait) {
        timer = setTimeout(() => {
          client.removeListener("message", onMessage);
          reject(new Error(`命令 ${command} 超时（${Math.round(timeoutMs / 1000)}s 未收到回包）`));
        }, timeoutMs);
      }
    });
  }

  // status
  pushAll() {
    return this.sendCommand("pushing.pushall", {}, { waitForResponse: false });
  }
  getVersion() {
    return this.sendCommand("info.get_version");
  }

  // print control
  pause() {
    return this.sendCommand("print.pause");
  }
  resume() {
    return this.sendCommand("print.resume");
  }
  stopPrint() {
    return this.sendCommand("print.stop");
  }
  /** 1 silent, 2 standard, 3 sport, 4 ludicrous */
  setSpeed(level: 1 | 2 | 3 | 4) {
    return this.sendCommand("print.print_speed", { param: String(level) });
  }
  sendGcode(gcode: string) {
    return this.sendCommand("print.gcode_line", { param: gcode.endsWith("\n") ? gcode : gcode + "\n" });
  }
  skipObjects(ids: number[]) {
    return this.sendCommand("print.skip_objects", { obj_list: ids });
  }

  startProject(o: ProjectFileOptions) {
    const plate = o.plate ?? 1;
    if (!o.ams_mapping || o.ams_mapping.length === 0) {
      throw new Error("ams_mapping 不能为空（-1 未用，0-15 AMS 槽位，254 外挂料盘）");
    }
    const h2 = this.isH2;
    const dir = (o.dir ?? (h2 ? "/" : "/cache/")).replace(/\/$/, "");
    const url = h2
      ? `ftp:///${[dir.replace(/^\//, ""), o.file].filter(Boolean).join("/")}`
      : `file:///sdcard${dir}/${o.file}`;
    const subtask = o.subtask_name ?? o.file.replace(/\.3mf$/i, "");
    if (h2) {
      const b = (v: unknown) => (v ? 1 : 0);
      const id = String(Date.now() & 0x7fffffff);
      const mapping2 = o.ams_mapping.map((v) => {
        if (v < 0 || v === 255) return { ams_id: 255, slot_id: 255 };
        if (v === 254) return { ams_id: 254, slot_id: 254 };
        if (v >= 128) return { ams_id: 128, slot_id: v - 128 };
        return { ams_id: Math.floor(v / 4), slot_id: v % 4 };
      });
      return this.sendCommand("print.project_file", {
        param: `Metadata/plate_${plate}.gcode`,
        url,
        file: o.file,
        md5: o.md5 ?? "",
        subtask_name: subtask,
        project_id: id,
        profile_id: "0",
        task_id: id,
        subtask_id: id,
        bed_type: o.bed_type ?? "auto",
        bed_leveling: b(o.bed_leveling !== false),
        auto_bed_leveling: 1,
        flow_cali: b(o.flow_cali === true),
        vibration_cali: b(o.vibration_cali === true),
        layer_inspect: b(o.layer_inspect),
        timelapse: b(o.timelapse),
        use_ams: o.use_ams !== false,
        cfg: "0",
        extrude_cali_flag: 0,
        extrude_cali_manual_mode: 0,
        nozzle_offset_cali: 0,
        ams_mapping: o.ams_mapping,
        ams_mapping2: mapping2,
      });
    }
    const params: Record<string, unknown> = {
      param: `Metadata/plate_${plate}.gcode`,
      url,
      subtask_name: subtask,
      file: o.file,
      project_id: "0",
      profile_id: "0",
      task_id: "0",
      subtask_id: "0",
      bed_type: o.bed_type ?? "auto",
      bed_leveling: o.bed_leveling !== false,
      flow_cali: o.flow_cali === true,
      vibration_cali: o.vibration_cali === true,
      layer_inspect: o.layer_inspect === true,
      timelapse: o.timelapse === true,
      use_ams: o.use_ams !== false,
      ams_mapping: o.ams_mapping,
    };
    if (o.md5) params.md5 = o.md5;
    return this.sendCommand("print.project_file", params);
  }

  // AMS / filament
  changeFilament(target: number, temp?: number) {
    const params: Record<string, unknown> = { target };
    if (temp !== undefined) {
      params.curr_temp = temp;
      params.tar_temp = temp;
    }
    return this.sendCommand("print.ams_change_filament", params);
  }
  unloadFilament() {
    return this.sendCommand("print.unload_filament");
  }
  setFilamentSetting(o: FilamentSettingOptions) {
    const color = o.tray_color.replace("#", "").toUpperCase();
    return this.sendCommand("print.ams_filament_setting", {
      ams_id: o.ams_id,
      tray_id: o.tray_id,
      tray_info_idx: o.tray_info_idx,
      tray_color: color.length === 6 ? `${color}FF` : color,
      nozzle_temp_min: o.nozzle_temp_min,
      nozzle_temp_max: o.nozzle_temp_max,
      tray_type: o.tray_type,
      setting_id: o.setting_id ?? "",
      ...(o.tray_id_name ? { tray_id_name: o.tray_id_name } : {}),
    });
  }
  setAmsUserSetting(amsId: number, o: { startup_read_option?: boolean; tray_read_option?: boolean; calibrate_remain_flag?: boolean }) {
    return this.sendCommand("print.ams_user_setting", {
      ams_id: amsId,
      startup_read_option: o.startup_read_option ?? true,
      tray_read_option: o.tray_read_option ?? true,
      calibrate_remain_flag: o.calibrate_remain_flag ?? false,
    });
  }
  amsControl(param: "resume" | "reset" | "pause") {
    return this.sendCommand("print.ams_control", { param });
  }

  // lights / camera / xcam
  setLight(node: "chamber_light" | "work_light", on: boolean) {
    return this.sendCommand("system.ledctrl", {
      led_node: node,
      led_mode: on ? "on" : "off",
      led_on_time: 500,
      led_off_time: 500,
      loop_times: 0,
      interval_time: 0,
    });
  }
  setRecording(enabled: boolean) {
    return this.sendCommand("camera.ipcam_record_set", { control: enabled ? "enable" : "disable" });
  }
  setTimelapse(enabled: boolean) {
    return this.sendCommand("camera.ipcam_timelapse", { control: enabled ? "enable" : "disable" });
  }
  setXcam(module: "first_layer_inspector" | "spaghetti_detector" | "buildplate_marker_detector" | "printing_monitor", control: boolean, opts: { print_halt?: boolean; halt_print_sensitivity?: "low" | "medium" | "high" } = {}) {
    return this.sendCommand("xcam.xcam_control_set", {
      module_name: module,
      control,
      print_halt: opts.print_halt ?? true,
      halt_print_sensitivity: opts.halt_print_sensitivity ?? "medium",
    });
  }
  setPrintOption(o: { auto_recovery?: boolean; filament_tangle_detect?: boolean; sound_enable?: boolean }) {
    return this.sendCommand("print.print_option", { option: 0, ...o });
  }
}
