import { createHash } from "crypto";
import { readZipEntries, extractZipEntry, type ZipEntry } from "./zip.js";

/**
 * Full 3MF analysis: plates, embedded G-code + MD5, filament SKU/color
 * requirements, object lists, and project-level filament declarations.
 * Works on both sliced (.gcode.3mf / printable) and unsliced project files.
 */

export interface PlateFilament {
  /** 1-based filament id as declared in slice_info.config */
  id: number;
  /** 0-based position in the project filament list (= id - 1) */
  position: number;
  /** Bambu filament SKU, e.g. "GFA00" (Bambu PLA Basic). Empty for generic. */
  trayInfoIdx: string;
  /** Material type, e.g. "PLA", "PETG" */
  type: string;
  /** "#RRGGBB" */
  color: string;
  usedM?: number;
  usedG?: number;
}

export interface PlateObject {
  /** identify_id used by skip_objects */
  id: number;
  name: string;
  skipped: boolean;
}

export interface PlateInfo {
  /** 1-based plate number */
  index: number;
  /** true if Metadata/plate_N.gcode exists (plate is printable) */
  hasGcode: boolean;
  /** MD5 of the plate gcode (lowercase hex), if sliced */
  gcodeMd5?: string;
  gcodeSizeBytes?: number;
  /** Estimated print time in seconds (slice_info "prediction") */
  predictionSeconds?: number;
  /** Estimated filament weight in grams */
  weightGrams?: number;
  bedType?: string;
  printerModelId?: string;
  nozzleDiameters?: string;
  /** Filaments this plate actually uses */
  filaments: PlateFilament[];
  /** 0-based positions into the project filament list (plate_N.json filament_ids) */
  usedFilamentPositions: number[];
  /** Colors parallel to usedFilamentPositions (plate_N.json filament_colors) */
  filamentColors: string[];
  objects: PlateObject[];
  /** H2 dual-extruder: per-project-filament extruder map, e.g. "1 1 2 1" */
  filamentMaps?: string;
}

export interface ThreeMfInfo {
  /** true if at least one plate has embedded gcode */
  sliced: boolean;
  plates: PlateInfo[];
  /** Number of filament slots declared at project level */
  projectFilamentCount: number;
  /** Project-level filament colors/types from project_settings.config, if present */
  projectFilamentColors?: string[];
  projectFilamentTypes?: string[];
  projectFilamentSettingsIds?: string[];
  printerSettingsId?: string;
}

/** Parse all `<tag ... />` occurrences in an XML snippet into attribute maps. */
function parseXmlTags(
  xml: string,
  tag: string,
): Array<Record<string, string>> {
  const results: Array<Record<string, string>> = [];
  const tagRe = new RegExp(`<${tag}\\b([^>]*?)/?>`, "g");
  const attrRe = /([\w:-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const attrs: Record<string, string> = {};
    let a: RegExpExecArray | null;
    attrRe.lastIndex = 0;
    while ((a = attrRe.exec(m[1])) !== null) {
      attrs[a[1]] = a[2];
    }
    results.push(attrs);
  }
  return results;
}

function normalizeColor(color: string | undefined): string {
  if (!color) return "";
  const hex = color.replace("#", "").toUpperCase();
  return hex.length >= 6 ? `#${hex.substring(0, 6)}` : `#${hex}`;
}

export function analyze3mf(buffer: Buffer): ThreeMfInfo {
  const entries = readZipEntries(buffer);

  const readText = (name: string): string | undefined => {
    const entry = entries.get(name);
    return entry ? extractZipEntry(buffer, entry).toString("utf8") : undefined;
  };

  // --- project_settings.config: project-level filament declarations ---
  let projectFilamentCount = 0;
  let projectFilamentColors: string[] | undefined;
  let projectFilamentTypes: string[] | undefined;
  let projectFilamentSettingsIds: string[] | undefined;
  let printerSettingsId: string | undefined;
  const projectSettingsRaw = readText("Metadata/project_settings.config");
  if (projectSettingsRaw) {
    try {
      const ps = JSON.parse(projectSettingsRaw);
      if (Array.isArray(ps.filament_colour)) {
        projectFilamentColors = ps.filament_colour.map((c: string) =>
          normalizeColor(c),
        );
        projectFilamentCount = ps.filament_colour.length;
      }
      if (Array.isArray(ps.filament_type)) {
        projectFilamentTypes = ps.filament_type.map(String);
      }
      if (Array.isArray(ps.filament_settings_id)) {
        projectFilamentSettingsIds = ps.filament_settings_id.map(String);
      }
      if (typeof ps.printer_settings_id === "string") {
        printerSettingsId = ps.printer_settings_id;
      }
    } catch {
      // malformed project settings: fall back to gcode header below
    }
  }

  // --- slice_info.config: per-plate metadata, filaments, objects ---
  const sliceInfoRaw = readText("Metadata/slice_info.config");
  const plateBlocks: string[] = [];
  if (sliceInfoRaw) {
    const blockRe = /<plate>([\s\S]*?)<\/plate>/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(sliceInfoRaw)) !== null) plateBlocks.push(m[1]);
  }

  // Collect plate numbers from gcode entries and slice_info blocks
  const plateNumbers = new Set<number>();
  for (const name of entries.keys()) {
    const gm = name.match(/^Metadata\/plate_(\d+)\.gcode$/);
    if (gm) plateNumbers.add(parseInt(gm[1], 10));
    const jm = name.match(/^Metadata\/plate_(\d+)\.json$/);
    if (jm) plateNumbers.add(parseInt(jm[1], 10));
  }

  const blockByIndex = new Map<number, string>();
  for (const block of plateBlocks) {
    const metas = parseXmlTags(block, "metadata");
    const indexMeta = metas.find((t) => t.key === "index");
    const idx = indexMeta ? parseInt(indexMeta.value, 10) : NaN;
    if (Number.isInteger(idx)) {
      blockByIndex.set(idx, block);
      plateNumbers.add(idx);
    }
  }

  const plates: PlateInfo[] = [];
  for (const index of Array.from(plateNumbers).sort((a, b) => a - b)) {
    const block = blockByIndex.get(index);
    const metas = block ? parseXmlTags(block, "metadata") : [];
    const metaValue = (key: string): string | undefined =>
      metas.find((t) => t.key === key)?.value;

    const gcodeEntry = entries.get(`Metadata/plate_${index}.gcode`);
    let gcodeMd5: string | undefined;
    if (gcodeEntry) {
      // Prefer the .md5 sidecar written by the slicer; verify-by-recompute
      // only when it's missing (saves inflating multi-MB gcode).
      const sidecar = readText(`Metadata/plate_${index}.gcode.md5`);
      if (sidecar && /^[0-9a-fA-F]{32}\s*$/.test(sidecar)) {
        gcodeMd5 = sidecar.trim().toLowerCase();
      } else {
        gcodeMd5 = createHash("md5")
          .update(extractZipEntry(buffer, gcodeEntry))
          .digest("hex");
      }
    }

    // plate_N.json: which project filaments this plate actually pulls
    let usedFilamentPositions: number[] = [];
    let filamentColors: string[] = [];
    let bedTypeFromJson: string | undefined;
    const plateJsonRaw = readText(`Metadata/plate_${index}.json`);
    if (plateJsonRaw) {
      try {
        const pj = JSON.parse(plateJsonRaw);
        if (Array.isArray(pj.filament_ids)) {
          usedFilamentPositions = pj.filament_ids.filter((n: unknown) =>
            Number.isInteger(n),
          );
        }
        if (Array.isArray(pj.filament_colors)) {
          filamentColors = pj.filament_colors.map((c: string) =>
            normalizeColor(c),
          );
        }
        if (typeof pj.bed_type === "string") bedTypeFromJson = pj.bed_type;
      } catch {
        // tolerate malformed plate json
      }
    }

    const filaments: PlateFilament[] = (
      block ? parseXmlTags(block, "filament") : []
    )
      .filter((f) => f.id !== undefined)
      .map((f) => ({
        id: parseInt(f.id, 10),
        position: parseInt(f.id, 10) - 1,
        trayInfoIdx: f.tray_info_idx || "",
        type: f.type || "",
        color: normalizeColor(f.color),
        usedM: f.used_m ? parseFloat(f.used_m) : undefined,
        usedG: f.used_g ? parseFloat(f.used_g) : undefined,
      }))
      .filter((f) => Number.isInteger(f.id));

    const objects: PlateObject[] = (
      block ? parseXmlTags(block, "object") : []
    )
      .map((o) => ({
        id: parseInt(o.identify_id ?? "", 10),
        name: o.name || "",
        skipped: o.skipped === "true",
      }))
      .filter((o) => Number.isInteger(o.id));

    const prediction = metaValue("prediction");
    const weight = metaValue("weight");

    plates.push({
      index,
      hasGcode: !!gcodeEntry,
      gcodeMd5,
      gcodeSizeBytes: gcodeEntry?.uncompressedSize,
      predictionSeconds: prediction ? parseFloat(prediction) : undefined,
      weightGrams: weight ? parseFloat(weight) : undefined,
      bedType: bedTypeFromJson,
      printerModelId: metaValue("printer_model_id"),
      nozzleDiameters: metaValue("nozzle_diameters"),
      filaments,
      usedFilamentPositions,
      filamentColors,
      objects,
      filamentMaps: metaValue("filament_maps"),
    });
  }

  // Fallback project filament count: gcode header `; filament_colour = #..;#..`
  if (projectFilamentCount === 0) {
    const firstGcodePlate = plates.find((p) => p.hasGcode);
    if (firstGcodePlate) {
      const entry = entries.get(
        `Metadata/plate_${firstGcodePlate.index}.gcode`,
      ) as ZipEntry;
      const head = extractZipEntry(buffer, entry)
        .subarray(0, 64 * 1024)
        .toString("utf8");
      const line = head.match(/;\s*filament_colour\s*=\s*([^\n\r]+)/i);
      if (line) {
        const colors = line[1].split(";").filter((s) => s.trim());
        projectFilamentCount = colors.length;
        projectFilamentColors = colors.map((c) => normalizeColor(c.trim()));
      }
    }
  }
  if (projectFilamentCount === 0) {
    // filament_maps has exactly one token per project filament slot
    for (const p of plates) {
      if (p.filamentMaps) {
        projectFilamentCount = Math.max(
          projectFilamentCount,
          p.filamentMaps.trim().split(/\s+/).length,
        );
      }
    }
  }
  if (projectFilamentCount === 0) {
    // last resort: widest plate declaration
    projectFilamentCount = Math.max(
      1,
      ...plates.map((p) =>
        Math.max(
          0,
          ...p.usedFilamentPositions.map((pos) => pos + 1),
          ...p.filaments.map((f) => f.id),
        ),
      ),
    );
  }

  return {
    sliced: plates.some((p) => p.hasGcode),
    plates,
    projectFilamentCount,
    projectFilamentColors,
    projectFilamentTypes,
    projectFilamentSettingsIds,
    printerSettingsId,
  };
}

/** Pick the plate to print: explicit number, or the first plate with gcode. */
export function selectPlate(info: ThreeMfInfo, plate?: number): PlateInfo {
  if (plate !== undefined) {
    const found = info.plates.find((p) => p.index === plate);
    if (!found) {
      throw new Error(
        `Plate ${plate} not found in 3MF. Available plates: ${info.plates.map((p) => p.index).join(", ") || "none"}`,
      );
    }
    if (!found.hasGcode) {
      throw new Error(
        `Plate ${plate} has no embedded G-code (not sliced). Slice the project first (slice_file tool) or pick a sliced plate.`,
      );
    }
    return found;
  }
  const sliced = info.plates.find((p) => p.hasGcode);
  if (!sliced) {
    throw new Error(
      "3MF contains no sliced plates (no Metadata/plate_<n>.gcode). Use the slice_file tool to produce a printable 3MF first.",
    );
  }
  return sliced;
}

/**
 * Build the list of filaments a plate needs, one per used project filament
 * position, merging slice_info detail with plate_N.json order.
 */
export function requiredFilaments(
  info: ThreeMfInfo,
  plate: PlateInfo,
): Array<{
  position: number;
  type: string;
  color: string;
  trayInfoIdx: string;
}> {
  const positions =
    plate.usedFilamentPositions.length > 0
      ? plate.usedFilamentPositions
      : plate.filaments.map((f) => f.position);

  if (positions.length === 0) {
    // Single-filament file with no metadata: assume position 0
    positions.push(0);
  }

  return positions.map((position, order) => {
    const detail =
      plate.filaments.find((f) => f.position === position) ??
      plate.filaments[order];
    const color =
      detail?.color ||
      plate.filamentColors[order] ||
      info.projectFilamentColors?.[position] ||
      "";
    const type = detail?.type || info.projectFilamentTypes?.[position] || "";
    return {
      position,
      type,
      color: normalizeColor(color),
      trayInfoIdx: detail?.trayInfoIdx || "",
    };
  });
}
