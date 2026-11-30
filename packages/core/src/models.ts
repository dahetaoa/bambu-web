import type { PrinterConfig } from "./types.js";

/**
 * Printer model detection and per-series behavior differences.
 *
 * Two firmware generations matter for printing:
 *  - "Classic" (P1/X1/A1 series): files live in /cache/, project_file uses
 *    url `file:///sdcard/...`, ams_mapping is padded to length 5.
 *  - "H2" (H2D/H2D Pro/H2S/H2C): files live at FTP root, project_file uses
 *    url `ftp:///<name>`, requires `file` + `md5` fields, ams_mapping must
 *    match the project filament count, and ams_mapping2 (ams_id/slot_id
 *    pairs) is required alongside it.
 */

// model_id (from 3MF slice_info / MQTT) -> marketing name
export const MODEL_ID_TO_NAME: Record<string, string> = {
  O1C: "H2C",
  O1C2: "H2C",
  O1D: "H2D",
  O1E: "H2D Pro",
  O1S: "H2S",
  N1: "A1 Mini",
  N2S: "A1",
  A1M: "A1 Mini",
  C11: "P1P",
  C12: "P1S",
  C13: "X1E",
  "BL-P001": "X1C",
  "BL-P002": "X1",
};

// Serial number prefix -> model (community-documented)
const SERIAL_PREFIX_TO_MODEL: Array<[string, string]> = [
  ["093", "H2S"],
  ["094", "H2D"],
  ["00M", "X1C"],
  ["00W", "X1"],
  ["03W", "X1E"],
  ["01S", "P1P"],
  ["01P", "P1S"],
  ["030", "A1"],
  ["039", "A1 Mini"],
];

const H2_MODEL_NAMES = new Set([
  "h2",
  "h2c",
  "h2d",
  "h2dpro",
  "h2d pro",
  "h2s",
]);

export function inferModelFromSerial(serial: string): string | undefined {
  for (const [prefix, model] of SERIAL_PREFIX_TO_MODEL) {
    if (serial.startsWith(prefix)) return model;
  }
  return undefined;
}

/** Resolve the model name from explicit config, falling back to serial prefix. */
export function resolveModel(config: {
  model?: string;
  serialNumber?: string;
}): string | undefined {
  if (config.model && config.model.trim()) return config.model.trim();
  if (config.serialNumber) return inferModelFromSerial(config.serialNumber);
  return undefined;
}

export function isH2Series(model?: string, serial?: string): boolean {
  if (model) {
    const normalized = model.trim().toLowerCase().replace(/\s+/g, " ");
    if (H2_MODEL_NAMES.has(normalized)) return true;
  }
  if (serial && (serial.startsWith("093") || serial.startsWith("094"))) {
    return true;
  }
  return false;
}

export function isH2Printer(config: PrinterConfig): boolean {
  return isH2Series(config.model, config.serialNumber);
}

/** Default directory where print files should be uploaded for this printer. */
export function defaultUploadDir(config: PrinterConfig): string {
  return isH2Printer(config) ? "/" : "/cache/";
}
