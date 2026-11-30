/** Printer connection settings persisted by the server. */
export interface PrinterConfig {
  id: string;
  name: string;
  host: string;
  accessCode: string;
  serialNumber: string;
  /** Marketing model name, e.g. "P1S", "X1C", "A1", "H2D". Inferred from the serial when omitted. */
  model?: string;
}

export interface AmsTrayReport {
  id: string;
  tray_type?: string;
  tray_sub_brands?: string;
  /** "RRGGBBAA" */
  tray_color?: string;
  /** Bambu filament SKU (e.g. "GFA00"); "" for unknown/custom spools */
  tray_info_idx?: string;
  tray_id_name?: string;
  tray_uuid?: string;
  tag_uid?: string;
  remain?: number;
  k?: number;
  n?: number;
  nozzle_temp_min?: string | number;
  nozzle_temp_max?: string | number;
  bed_temp?: string;
  bed_temp_type?: string;
  cols?: string[];
  ctype?: number;
  drying_temp?: string;
  drying_time?: string;
  xcam_info?: string;
  tray_weight?: string;
  tray_diameter?: string;
  [key: string]: unknown;
}

export interface AmsUnitReport {
  id: string;
  humidity?: string;
  temp?: string;
  tray?: AmsTrayReport[];
  info?: string;
  dry_time?: number;
  [key: string]: unknown;
}

export interface AmsReport {
  ams?: AmsUnitReport[];
  ams_exist_bits?: string;
  tray_exist_bits?: string;
  tray_is_bbl_bits?: string;
  tray_read_done_bits?: string;
  tray_reading_bits?: string;
  tray_tar?: string;
  tray_now?: string;
  tray_pre?: string;
  version?: number;
  insert_flag?: boolean;
  power_on_flag?: boolean;
  [key: string]: unknown;
}

export interface LightReport {
  node: string;
  mode: string;
}

export interface HmsEntry {
  attr: number;
  code: number;
}

/**
 * Merged view of `device/<SN>/report` -> `print` payloads. Every field is
 * optional: P1 firmware pushes deltas, and models differ in what they report.
 */
export interface PrinterStatus {
  gcode_state?: string;
  print_type?: string;
  mc_percent?: number;
  mc_remaining_time?: number;
  mc_print_stage?: string;
  mc_print_sub_stage?: number;
  mc_print_line_number?: string;
  mc_print_error_code?: string;
  layer_num?: number;
  total_layer_num?: number;
  subtask_name?: string;
  gcode_file?: string;
  gcode_file_prepare_percent?: string;
  gcode_start_time?: string;
  task_id?: string;
  subtask_id?: string;
  project_id?: string;
  profile_id?: string;
  stg?: number[];
  stg_cur?: number;
  print_real_action?: number;
  print_gcode_action?: number;

  nozzle_temper?: number;
  nozzle_target_temper?: number;
  bed_temper?: number;
  bed_target_temper?: number;
  chamber_temper?: number;

  big_fan1_speed?: string;
  big_fan2_speed?: string;
  cooling_fan_speed?: string;
  heatbreak_fan_speed?: string;
  fan_gear?: number;

  spd_lvl?: number;
  spd_mag?: number;

  ams?: AmsReport;
  vt_tray?: AmsTrayReport;
  ams_rfid_status?: number;
  ams_status?: number;

  lights_report?: LightReport[];
  hms?: HmsEntry[];

  print_error?: number;
  hw_switch_state?: number;
  wifi_signal?: string;
  sdcard?: boolean;
  force_upgrade?: boolean;
  home_flag?: number;
  nozzle_diameter?: string;
  nozzle_type?: string;
  lifecycle?: string;
  cali_version?: number;
  online?: { ahb?: boolean; rfid?: boolean; version?: number };

  ipcam?: {
    ipcam_dev?: string;
    ipcam_record?: string;
    timelapse?: string;
    resolution?: string;
    mode_bits?: number;
    tutk_server?: string;
    rtsp_url?: string;
    [key: string]: unknown;
  };
  xcam?: {
    allow_skip_parts?: boolean;
    buildplate_marker_detector?: boolean;
    first_layer_inspector?: boolean;
    halt_print_sensitivity?: string;
    print_halt?: boolean;
    printing_monitor?: boolean;
    spaghetti_detector?: boolean;
    [key: string]: unknown;
  };
  xcam_status?: string;
  upgrade_state?: Record<string, unknown>;
  upload?: Record<string, unknown>;
  net?: Record<string, unknown>;
  s_obj?: number[];

  [key: string]: unknown;
}

export interface FileInfo {
  name: string;
  size: number;
  /** ISO timestamp when known */
  date: string;
  type: "file" | "directory";
}

export type ConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "busy"
  | "unreachable"
  | "unauthorized"
  | "error";

export interface ConnectionInfo {
  state: ConnectionState;
  since: string;
  attempts: number;
  lastError?: string;
  nextRetryAt?: string;
}
