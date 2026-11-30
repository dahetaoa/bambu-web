import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { readZipEntries, extractZipEntry, writeZip } from "./zip.js";
import {
  TOP_SURFACE_CAPABLE_PATTERNS,
  SETTING_DOCS,
} from "./slicer-docs.js";

const execFileAsync = promisify(execFile);

/**
 * BambuStudio CLI wrapper: turn an STL or (unsliced) 3MF into a printable
 * 3MF with embedded plate G-code.
 *
 * The CLI binary is located via (in order): explicit argument,
 * BAMBU_STUDIO_CLI env var, $PATH, common install locations.
 * Settings come from BBL profiles bundled with the installation, a
 * "template" (a previously sliced 3MF whose project settings we reuse),
 * or the input 3MF's own embedded settings.
 */

const CLI_CANDIDATES = [
  "bambu-studio",
  "BambuStudio",
  path.join(os.homedir(), "squashfs-root", "bin", "bambu-studio"),
  "/opt/bambustudio/bin/bambu-studio",
  "/Applications/BambuStudio.app/Contents/MacOS/BambuStudio",
  "C:\\Program Files\\Bambu Studio\\bambu-studio.exe",
];

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findInPath(name: string): string | undefined {
  const dirs = (process.env.PATH || "").split(path.delimiter);
  const exts = process.platform === "win32" ? [".exe", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export function findSlicerCli(explicit?: string): string {
  if (explicit) {
    if (isExecutable(explicit)) return explicit;
    throw new Error(`Slicer CLI not found or not executable: ${explicit}`);
  }
  if (process.env.BAMBU_STUDIO_CLI) {
    if (isExecutable(process.env.BAMBU_STUDIO_CLI)) {
      return process.env.BAMBU_STUDIO_CLI;
    }
    throw new Error(
      `BAMBU_STUDIO_CLI points to a missing/non-executable file: ${process.env.BAMBU_STUDIO_CLI}`,
    );
  }
  for (const candidate of CLI_CANDIDATES) {
    if (candidate.includes(path.sep) || candidate.includes("/")) {
      if (isExecutable(candidate)) return candidate;
    } else {
      const found = findInPath(candidate);
      if (found) return found;
    }
  }
  throw new Error(
    "BambuStudio CLI not found. Install Bambu Studio and set the " +
      "BAMBU_STUDIO_CLI env var to the binary (on Linux: extract the " +
      "AppImage with --appimage-extract and point at squashfs-root/bin/bambu-studio).",
  );
}

/** Directories that may contain BBL system profiles (machine/process/filament). */
export function profileRoots(cliPath: string): string[] {
  const roots: string[] = [];
  if (process.env.BAMBU_PROFILES_DIR) roots.push(process.env.BAMBU_PROFILES_DIR);
  // AppImage / linux layout: <root>/bin/bambu-studio + <root>/resources/profiles/BBL
  roots.push(
    path.resolve(path.dirname(cliPath), "..", "resources", "profiles", "BBL"),
  );
  roots.push(
    "/Applications/BambuStudio.app/Contents/Resources/profiles/BBL",
    path.join(os.homedir(), ".config", "BambuStudio", "system", "BBL"),
    path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "BambuStudio",
      "system",
      "BBL",
    ),
  );
  if (process.env.APPDATA) {
    roots.push(path.join(process.env.APPDATA, "BambuStudio", "system", "BBL"));
  }
  return roots.filter((r) => fs.existsSync(r));
}

export function resolveProfile(
  cliPath: string,
  category: "machine" | "process" | "filament",
  nameOrPath: string,
): string {
  if (fs.existsSync(nameOrPath) && nameOrPath.endsWith(".json")) {
    return nameOrPath;
  }
  const name = nameOrPath.replace(/\.json$/i, "");
  for (const root of profileRoots(cliPath)) {
    const candidate = path.join(root, category, `${name}.json`);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `${category} profile "${nameOrPath}" not found. Use list_slicer_profiles to see available names, or pass an absolute path to a profile JSON.`,
  );
}

export function listProfiles(
  cliPath: string,
  category: "machine" | "process" | "filament",
  query?: string,
): string[] {
  const names = new Set<string>();
  for (const root of profileRoots(cliPath)) {
    const dir = path.join(root, category);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      const name = entry.replace(/\.json$/, "");
      if (!query || name.toLowerCase().includes(query.toLowerCase())) {
        names.add(name);
      }
    }
  }
  return Array.from(names).sort();
}

/**
 * BambuStudio's CLI loads --load-settings / --load-filaments files verbatim:
 * it resolves neither the `inherits` chain nor the `include` list that the
 * GUI resolves at runtime (upstream #9636 / #9968). A leaf profile passed
 * straight in silently slices with built-in defaults — wrong bed temps,
 * generic start G-code. Flatten the tree ourselves: parents first, then
 * includes, then the profile's own keys.
 */
const PROFILE_BOOKKEEPING = new Set([
  "name",
  "from",
  "inherits",
  "include",
  "instantiation",
  "setting_id",
  "type",
]);

export function flattenProfileTree(
  cliPath: string,
  category: "machine" | "process" | "filament",
  json: Record<string, any>,
  depth: number,
): Record<string, any> {
  if (depth > 12) {
    throw new Error(`Profile inherits/include chain too deep at ${json?.name}`);
  }
  const merged: Record<string, any> = {};
  if (typeof json.inherits === "string" && json.inherits.trim()) {
    const parentPath = resolveProfile(cliPath, category, json.inherits);
    const parent = JSON.parse(fs.readFileSync(parentPath, "utf8"));
    Object.assign(merged, flattenProfileTree(cliPath, category, parent, depth + 1));
  }
  if (Array.isArray(json.include)) {
    for (const inc of json.include) {
      try {
        const incPath = resolveProfile(cliPath, category, String(inc));
        const incJson = JSON.parse(fs.readFileSync(incPath, "utf8"));
        Object.assign(
          merged,
          flattenProfileTree(cliPath, category, incJson, depth + 1),
        );
      } catch {
        // missing include snippet: keep going with what we have
      }
    }
  }
  for (const [k, v] of Object.entries(json)) {
    if (PROFILE_BOOKKEEPING.has(k)) continue;
    merged[k] = v;
  }
  return merged;
}

export function flattenProfile(
  cliPath: string,
  category: "machine" | "process" | "filament",
  nameOrPath: string,
  workDir: string,
  ensureCompatibleWith?: string,
): { path: string; name: string } {
  const leafPath = resolveProfile(cliPath, category, nameOrPath);
  const leaf = JSON.parse(fs.readFileSync(leafPath, "utf8"));
  const name: string =
    typeof leaf.name === "string" && leaf.name
      ? leaf.name
      : path.basename(leafPath, ".json");

  // User-authored profiles without inheritance pass through untouched.
  if (!leaf.inherits && !Array.isArray(leaf.include)) {
    return { path: leafPath, name };
  }

  const flat = flattenProfileTree(cliPath, category, leaf, 0);
  flat.type = category;
  flat.name = name;
  flat.from = "User";
  flat.inherits = name === nameOrPath ? name : nameOrPath;
  if (category === "machine") {
    flat.printer_settings_id = name;
    if (
      flat.nozzle_volume_type === undefined &&
      Array.isArray(flat.default_nozzle_volume_type) &&
      flat.default_nozzle_volume_type.length > 0
    ) {
      // GUI derives this scalar implicitly; both nozzles always match
      flat.nozzle_volume_type = flat.default_nozzle_volume_type[0];
    }
  } else if (category === "process") {
    flat.print_settings_id = name;
  }
  if (
    ensureCompatibleWith &&
    Array.isArray(flat.compatible_printers) &&
    !flat.compatible_printers.includes(ensureCompatibleWith)
  ) {
    flat.compatible_printers = [
      ...flat.compatible_printers,
      ensureCompatibleWith,
    ];
  }

  const safe = name.replace(/[^\w.-]+/g, "_");
  const out = path.join(workDir, `flat_${category}_${safe}.json`);
  fs.writeFileSync(out, JSON.stringify(flat, null, 1));
  return { path: out, name };
}

/** Extract Metadata/project_settings.config from a 3MF into a temp JSON file. */
function extractProjectSettings(
  threeMfPath: string,
  workDir: string,
): string | undefined {
  const buf = fs.readFileSync(threeMfPath);
  const entries = readZipEntries(buf);
  const entry = entries.get("Metadata/project_settings.config");
  if (!entry) return undefined;
  const out = path.join(workDir, "template_settings.json");
  fs.writeFileSync(out, extractZipEntry(buf, entry));
  return out;
}

/**
 * Turn a combined project config (Metadata/project_settings.config) into
 * files the CLI accepts. The raw file is rejected ("from: project
 * unsupported"), so we:
 *   1. resolve the machine profile named by printer_settings_id,
 *   2. rewrite the combined config as a User process preset that declares
 *      compatibility with that machine (filament keys carry over too).
 */
function prepareCombinedConfig(
  cliPath: string,
  combinedPath: string,
  workDir: string,
  machineOverride?: string,
): {
  machinePath: string;
  processPath: string;
  machineName: string;
  notes: string[];
} {
  const combined = JSON.parse(fs.readFileSync(combinedPath, "utf8"));

  const machineName: string | undefined =
    machineOverride || combined.printer_settings_id;
  if (!machineName) {
    throw new Error(
      "Template settings have no printer_settings_id; pass machine explicitly.",
    );
  }
  let machine: { path: string; name: string };
  try {
    machine = flattenProfile(cliPath, "machine", machineName, workDir);
  } catch (err: any) {
    throw new Error(
      `Template references machine profile "${machineName}" which is not installed. ${err.message}`,
    );
  }

  const process = { ...combined };
  process.from = "User";
  process.type = "process";
  process.name = `${combined.print_settings_id || "Template"} (template)`;
  process.compatible_printers = [machine.name];
  const notes = applyKnownSettingRules(process);
  const processPath = path.join(workDir, "template_process.json");
  fs.writeFileSync(processPath, JSON.stringify(process, null, 2));

  return {
    machinePath: machine.path,
    processPath,
    machineName: machine.name,
    notes,
  };
}

/** True when a settings JSON is a combined project config, not a typed preset. */
function isCombinedConfig(filePath: string): boolean {
  try {
    const json = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return (
      typeof json === "object" &&
      json !== null &&
      json.printer_settings_id !== undefined &&
      (json.type === undefined || json.from === "project")
    );
  } catch {
    return false;
  }
}

/**
 * BambuStudio writes Metadata/model_settings.config with raw, unescaped
 * quotes inside XML attribute values (e.g. compatible_printers lists).
 * Its own loader then rejects the file ("Loading of a model file failed").
 * Escape the inner quotes; return the fixed XML or undefined if untouched.
 */
function fixModelSettingsXml(xml: string): string | undefined {
  let changed = false;
  const fixed = xml.replace(
    /value="(.*)"\s*\/>/g,
    (whole, inner: string) => {
      if (!inner.includes('"')) return whole;
      changed = true;
      return `value="${inner.replace(/"/g, "&quot;")}"/>`;
    },
  );
  return changed ? fixed : undefined;
}

/**
 * Prepare a 3MF for CLI input: fix the malformed model_settings.config when
 * present. Returns the path to a sanitized copy in workDir, or the original
 * path when no fix was needed.
 */
function sanitize3mfForCli(input: string, workDir: string): string {
  const buf = fs.readFileSync(input);
  let entries;
  try {
    entries = readZipEntries(buf);
  } catch {
    return input; // let the CLI produce its own error for non-zip input
  }
  const target = entries.get("Metadata/model_settings.config");
  if (!target) return input;
  const xml = extractZipEntry(buf, target).toString("utf8");
  const fixed = fixModelSettingsXml(xml);
  if (fixed === undefined) return input;

  const files = Array.from(entries.values())
    .filter((e) => !e.name.endsWith("/"))
    .map((e) => ({
      name: e.name,
      data:
        e.name === "Metadata/model_settings.config"
          ? Buffer.from(fixed, "utf8")
          : extractZipEntry(buf, e),
    }));
  const out = path.join(workDir, `sanitized_${path.basename(input)}`);
  fs.writeFileSync(out, writeZip(files));
  return out;
}

/** Bambu config JSONs store scalars as strings and lists as string arrays. */
function toConfigValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return String(v);
  return v;
}

/**
 * Auto-correct setting combinations that BambuStudio rejects with only a
 * vague "Invalid parameter value(s)" error. Returns human-readable notes
 * about every correction made.
 */
function applyKnownSettingRules(cfg: Record<string, any>): string[] {
  const notes: string[] = [];

  // "Rectilinear" is the GUI label; the config value is "zig-zag".
  if (
    typeof cfg.sparse_infill_pattern === "string" &&
    cfg.sparse_infill_pattern.trim().toLowerCase() === "rectilinear"
  ) {
    cfg.sparse_infill_pattern = "zig-zag";
    notes.push(
      'sparse_infill_pattern: "rectilinear" is a GUI label, not a config value — corrected to "zig-zag".',
    );
  }

  // 100% sparse infill only validates with top-surface-capable patterns
  // (PrintConfig.cpp: pattern must be a top_surface_pattern enum value).
  const density = parseFloat(String(cfg.sparse_infill_density ?? ""));
  if (Number.isFinite(density) && density >= 99.999) {
    const pattern = String(cfg.sparse_infill_pattern ?? "");
    if (!TOP_SURFACE_CAPABLE_PATTERNS.includes(pattern)) {
      cfg.sparse_infill_pattern = "zig-zag";
      notes.push(
        `sparse_infill_pattern "${pattern || "(profile default)"}" is rejected by BambuStudio at 100% density — ` +
          `switched to "zig-zag" (GUI: Rectilinear). Other valid choices: ${TOP_SURFACE_CAPABLE_PATTERNS.join(", ")}.`,
      );
    }
  }

  return notes;
}

// Enum whitelists from the docs table, for zero-launch validation.
const ENUM_VALUE_MAP = new Map<string, string[]>(
  SETTING_DOCS.filter(
    (d) => d.values && d.type.includes("enum") && !d.key.includes(" "),
  ).map((d) => [d.key, d.values!]),
);

/**
 * Validate override values locally so a bad batch fails in one readable
 * error instead of forcing callers to bisect settings across many CLI
 * launches. Runs AFTER applyKnownSettingRules, so auto-corrected values
 * (e.g. "rectilinear") don't trip it.
 */
function validateMergedOverrides(
  merged: Record<string, any>,
  overrideKeys: string[],
  baseKeys: Set<string>,
  notes: string[],
): void {
  const errors: string[] = [];
  for (const key of overrideKeys) {
    const allowed = ENUM_VALUE_MAP.get(key);
    if (allowed) {
      const raw = merged[key];
      const values = Array.isArray(raw) ? raw.map(String) : [String(raw)];
      for (const v of values) {
        if (!allowed.includes(v)) {
          errors.push(
            `${key}: "${v}" is not a valid value. Valid: ${allowed.join(", ")}`,
          );
        }
      }
    }
  }
  const density = parseFloat(String(merged.sparse_infill_density ?? ""));
  if (
    overrideKeys.includes("sparse_infill_density") &&
    Number.isFinite(density) &&
    (density < 0 || density > 100)
  ) {
    errors.push(
      `sparse_infill_density: ${density} is out of range (0-100, e.g. "20%").`,
    );
  }
  if (errors.length > 0) {
    throw new Error(
      `Invalid override value(s) — nothing was sliced:\n` +
        errors.map((e) => `  - ${e}`).join("\n") +
        `\nUse the slicer_setting_docs tool to check key formats and valid values.`,
    );
  }
  // Unknown keys are only a warning: the docs table is curated, not complete.
  for (const key of overrideKeys) {
    const documented = SETTING_DOCS.some(
      (d) => d.key === key || d.aliases?.includes(key),
    );
    if (!documented && !baseKeys.has(key)) {
      notes.push(
        `Override "${key}" is neither a documented setting nor present in the base profile — the CLI may ignore or reject it. Check slicer_setting_docs.`,
      );
    }
  }
}

export interface SliceOptions {
  input: string;
  output?: string;
  /** 1-based plate to slice; 0 or undefined = all plates */
  plate?: number;
  /** Template: sliced .3mf (its project settings are reused) or a settings .json/.config */
  settings?: string;
  /** Machine profile name (e.g. "Bambu Lab P1S 0.4 nozzle") or path */
  machine?: string;
  /** Process profile name (e.g. "0.20mm Standard @BBL X1C") or path */
  process?: string;
  /** Filament profile names or paths, one per filament slot */
  filaments?: string[];
  /** Key/value setting overrides applied on top of everything else */
  overrides?: Record<string, unknown>;
  arrange?: boolean;
  orient?: boolean;
  scale?: number;
  rotate?: number;
  repetitions?: number;
  bed_type?: string;
  cli?: string;
  timeoutMs?: number;
}

export interface SliceResult {
  outputPath: string;
  /** BambuStudio's result.json, when produced */
  resultJson?: any;
  cliPath: string;
  logTail: string;
  /** Auto-corrections and warnings worth surfacing to the caller */
  notes: string[];
}

/**
 * Mesh formats the BambuStudio CLI model loader accepts (its own error
 * message when fed anything else: "Input file must have .stl, .obj,
 * .amf(.xml), .gltf, .glb, .fbx extension"). STL/OBJ/AMF/glTF verified
 * against CLI 02.08; STEP and PLY are GUI-only. .3mf goes through the
 * project loader instead.
 */
const MESH_INPUT_EXTS = [".stl", ".obj", ".amf", ".gltf", ".glb", ".fbx"];

/** Where sliceFile will write by default for a given input. */
export function defaultSliceOutputPath(input: string): string {
  const name = `${path.basename(input).replace(/\.(stl|3mf|obj|amf|gltf|glb|fbx)$/i, "")}_sliced.3mf`;
  return path.join(path.dirname(path.resolve(input)), name);
}

export async function sliceFile(options: SliceOptions): Promise<SliceResult> {
  const cliPath = findSlicerCli(options.cli);
  const input = path.resolve(options.input);
  if (!fs.existsSync(input)) {
    throw new Error(`Input file not found: ${input}`);
  }
  const lower = input.toLowerCase();
  const is3mf = lower.endsWith(".3mf");
  const isMesh = MESH_INPUT_EXTS.some((e) => lower.endsWith(e));
  if (!isMesh && !is3mf) {
    throw new Error(
      `Slicing accepts .3mf project files or mesh files (${MESH_INPUT_EXTS.join(", ")}). ` +
        "STEP and PLY are not supported by the BambuStudio CLI — convert to STL/OBJ first.",
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bambu-slice-"));
  try {
    // Work around a BambuStudio export bug that breaks re-loading 3MFs
    const cliInput = is3mf ? sanitize3mfForCli(input, workDir) : input;
    // --- resolve settings files (later entries override earlier ones) ---
    const settingsParts: string[] = [];
    const ruleNotes: string[] = [];
    let templateProcessed = false;
    let machineName: string | undefined;

    if (options.settings) {
      const s = path.resolve(options.settings);
      if (!fs.existsSync(s)) {
        throw new Error(`Settings template not found: ${s}`);
      }
      let combinedPath: string | undefined;
      if (s.toLowerCase().endsWith(".3mf")) {
        combinedPath = extractProjectSettings(s, workDir);
        if (!combinedPath) {
          throw new Error(
            `Template 3MF has no Metadata/project_settings.config: ${s}`,
          );
        }
      } else if (isCombinedConfig(s)) {
        combinedPath = s;
      }
      if (combinedPath) {
        const prepared = prepareCombinedConfig(
          cliPath,
          combinedPath,
          workDir,
          options.machine,
        );
        settingsParts.push(prepared.machinePath, prepared.processPath);
        machineName = prepared.machineName;
        ruleNotes.push(...prepared.notes);
        templateProcessed = true;
      } else {
        // already a typed preset file (machine/process/filament JSON)
        settingsParts.push(s);
      }
    }

    if (options.machine && !templateProcessed) {
      const machine = flattenProfile(
        cliPath,
        "machine",
        options.machine,
        workDir,
      );
      settingsParts.push(machine.path);
      machineName = machine.name;
    }
    if (options.process) {
      settingsParts.push(
        flattenProfile(cliPath, "process", options.process, workDir, machineName)
          .path,
      );
    }

    if (isMesh && settingsParts.length === 0) {
      throw new Error(
        "Slicing a mesh file (STL/OBJ/AMF/glTF/FBX) needs settings: pass machine + process profile names " +
          '(e.g. machine="Bambu Lab P1S 0.4 nozzle", process="0.20mm Standard @BBL X1C"), ' +
          "or a settings template (a previously sliced 3MF for your printer: settings_template_slice_id / settings_template_model_id). " +
          "Use list_slicer_profiles to browse available profiles.",
      );
    }

    // Overrides are merged into a copy of the last settings file so the CLI
    // sees a well-formed config (a bare key/value fragment can be rejected).
    if (options.overrides && Object.keys(options.overrides).length > 0) {
      if (settingsParts.length === 0 && is3mf) {
        // No explicit settings: reuse the input 3MF's own embedded settings
        // as the base the overrides apply to.
        const extracted = extractProjectSettings(input, workDir);
        if (extracted) {
          const { machinePath, processPath } = prepareCombinedConfig(
            cliPath,
            extracted,
            workDir,
            options.machine,
          );
          settingsParts.push(machinePath, processPath);
        }
      }
      const baseFile = settingsParts[settingsParts.length - 1];
      if (!baseFile) {
        throw new Error(
          "overrides need a settings source (template/machine/process, or a 3MF with embedded settings).",
        );
      }
      const merged = JSON.parse(fs.readFileSync(baseFile, "utf8"));
      const baseKeys = new Set(Object.keys(merged));
      for (const [k, v] of Object.entries(options.overrides)) {
        merged[k] = toConfigValue(v);
      }
      ruleNotes.push(...applyKnownSettingRules(merged));
      validateMergedOverrides(
        merged,
        Object.keys(options.overrides),
        baseKeys,
        ruleNotes,
      );
      const mergedPath = path.join(workDir, "settings_with_overrides.json");
      fs.writeFileSync(mergedPath, JSON.stringify(merged, null, 2));
      settingsParts[settingsParts.length - 1] = mergedPath;
    }

    const filamentPaths = (options.filaments ?? []).map(
      (f) =>
        flattenProfile(cliPath, "filament", f, workDir, machineName).path,
    );

    // --- build CLI arguments ---
    // Own --datadir per run: keeps the CLI from fighting a running Bambu
    // Studio GUI over the shared config directory (crash source on macOS)
    // and from polluting the user's GUI configuration.
    const dataDir = path.join(workDir, "datadir");
    fs.mkdirSync(dataDir, { recursive: true });
    const outputName = `${path.basename(input).replace(/\.(stl|3mf|obj|amf|gltf|glb|fbx)$/i, "")}_sliced.3mf`;
    const args: string[] = [
      "--datadir",
      dataDir,
      "--debug",
      "1",
      "--slice",
      String(options.plate ?? 0),
      "--outputdir",
      workDir,
      "--export-3mf",
      outputName,
      "--allow-newer-file",
    ];
    if (settingsParts.length > 0) {
      args.push("--load-settings", settingsParts.join(";"));
    }
    if (filamentPaths.length > 0) {
      args.push("--load-filaments", filamentPaths.join(";"));
      args.push("--load-defaultfila");
    }
    const arrange = options.arrange ?? isMesh;
    const orient = options.orient ?? isMesh;
    args.push("--arrange", arrange ? "1" : "0");
    args.push("--orient", orient ? "1" : "0");
    if (options.scale !== undefined) {
      args.push("--scale", String(options.scale));
      // Bambu scales around the existing object center. Enlarging can move
      // its bottom below Z=0, silently clipping it unless it is lifted again.
      if (options.scale !== 1) args.push("--ensure-on-bed");
    }
    if (options.rotate !== undefined)
      args.push("--rotate", String(options.rotate));
    if (options.repetitions !== undefined)
      args.push("--repetitions", String(options.repetitions));
    if (options.bed_type) args.push("--curr-bed-type", options.bed_type);
    args.push(cliInput);

    let stdout = "";
    let stderr = "";
    const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
    // Upstream BambuStudio occasionally SIGSEGVs in its 3MF export writer
    // (mz_zip_writer_add_from_zip_reader) — transient, so one retry is worth
    // it before reporting failure.
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await execFileAsync(cliPath, args, {
          timeout: timeoutMs,
          maxBuffer: 64 * 1024 * 1024,
          cwd: workDir,
        });
        stdout = res.stdout ?? "";
        stderr = res.stderr ?? "";
        break;
      } catch (err: any) {
        stdout = err.stdout ?? "";
        stderr = err.stderr ?? "";
        const resultJson = readResultJson(workDir);
        // macOS: the CLI sometimes crashes during teardown AFTER a successful
        // export ("BambuStudio quit unexpectedly"). The output is fine — don't
        // fail the slice over it.
        if (
          fs.existsSync(path.join(workDir, outputName)) &&
          resultJson?.error_string === "Success."
        ) {
          ruleNotes.push(
            `BambuStudio CLI exited abnormally (${err.signal ?? `code ${err.code}`}) after exporting successfully — output verified, safe to ignore (known CLI teardown crash, mostly seen on macOS). ` +
              `If macOS showed a "BambuStudio quit unexpectedly" dialog, it was this slicer subprocess — the Bambu Studio GUI app is unaffected.`,
          );
          break;
        }

        // Timeout: execFile kills the child with SIGTERM and sets .killed.
        if (err.killed && err.signal === "SIGTERM") {
          throw new Error(
            `Slicing timed out after ${Math.round(timeoutMs / 1000)}s and was aborted. ` +
              `Fine layer heights and large models can take a long time — ` +
              `simplify the model, use a coarser layer height, or raise the slicer timeout.`,
          );
        }

        // Hard crash (SIGSEGV & friends): retry once, then report clearly.
        // xvfb-run can encode a fatal signal as 128 + signal. Bambu also
        // returns negative application errors: -100 becomes exit 156 on
        // POSIX, which is NOT signal 28. Prefer its structured result and
        // only recognize common fatal signals when no result was written.
        const crashSignal =
          err.signal ||
          (!resultJson && [132, 134, 135, 136, 137, 139].includes(err.code)
            ? `signal ${err.code - 128}`
            : undefined);
        if (crashSignal && attempt === 1) {
          ruleNotes.push(
            `BambuStudio crashed (${crashSignal}) — retried once (known upstream instability in the 3MF export path). ` +
              `Any macOS "BambuStudio quit unexpectedly" dialog came from this slicer subprocess, not the Bambu Studio GUI app.`,
          );
          try {
            fs.rmSync(path.join(workDir, outputName), { force: true });
          } catch {}
          continue;
        }
        if (crashSignal) {
          throw new Error(
            `BambuStudio exited on ${crashSignal} while slicing. ` +
              `Already retried once. Check the model, slicer logs and available memory. ` +
              `Log tail:\n${lastLines(stderr || stdout, 8)}`,
          );
        }

        const plateWarnings = Array.isArray(resultJson?.sliced_plates)
          ? resultJson.sliced_plates.flatMap((plate: any) =>
              typeof plate.warning_message === "string" && plate.warning_message.trim()
                ? [`Plate ${plate.id ?? "?"}: ${plate.warning_message.trim()}`]
                : [])
          : [];
        const detail =
          [resultJson?.error_string, ...plateWarnings].filter(Boolean).join("\n") ||
          lastLines(stderr, 15) ||
          lastLines(stdout, 15) ||
          err.message;
        let hint = "";
        if (/empty layer|too thin/i.test(String(detail))) {
          hint = "\nHint: check the model import unit and dimensions (STL has no unit metadata), thin walls and mesh integrity.";
        }
        if (/invalid parameter value/i.test(String(detail))) {
          hint =
            "\nHint: enum settings need CONFIG values, not GUI labels " +
            '(e.g. sparse_infill_pattern "zig-zag", not "Rectilinear"), and 100% sparse_infill_density ' +
            `only works with: ${TOP_SURFACE_CAPABLE_PATTERNS.join(", ")}. ` +
            "Use the slicer_setting_docs tool to check key formats and valid values.";
        }
        throw new Error(
          `BambuStudio CLI failed (exit ${err.code ?? "?"}): ${detail}${hint}`,
        );
      }
    }

    const produced = path.join(workDir, outputName);
    if (!fs.existsSync(produced)) {
      throw new Error(
        `Slicer reported success but produced no output 3MF. Log tail:\n${lastLines(stderr || stdout, 20)}`,
      );
    }

    let outputPath = options.output
      ? path.resolve(options.output)
      : path.join(path.dirname(input), outputName);
    try {
      fs.copyFileSync(produced, outputPath);
    } catch (copyErr: any) {
      // Sandboxed callers (macOS "Operation not permitted") may not be able
      // to write next to the input — fall back to the system temp dir.
      const fallback = path.join(
        os.tmpdir(),
        `${Date.now().toString(36)}-${outputName}`,
      );
      fs.copyFileSync(produced, fallback);
      ruleNotes.push(
        `Could not write ${outputPath} (${copyErr.code ?? copyErr.message}) — saved to ${fallback} instead.`,
      );
      outputPath = fallback;
    }

    return {
      outputPath,
      resultJson: readResultJson(workDir),
      cliPath,
      logTail: lastLines(stderr || stdout, 10),
      notes: ruleNotes,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function readResultJson(dir: string): any | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function lastLines(text: string, n: number): string {
  const lines = text.trim().split(/\r?\n/);
  return lines.slice(-n).join("\n");
}
