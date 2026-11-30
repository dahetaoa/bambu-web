import * as fs from "node:fs";
import * as path from "node:path";
import { findSlicerCli, profileRoots, flattenProfileTree } from "./slicer.js";

/**
 * Read-only catalog of the BambuStudio system profiles (machine / process /
 * filament) with the inherits/include chain resolved, shaped for a UI.
 */

export interface MachineProfile {
  name: string;
  model: string;
  nozzle: string;
  bedSize: { x: number; y: number; z: number };
  defaultProcess?: string;
  defaultFilaments: string[];
}

export interface ProcessProfile {
  name: string;
  layerHeight: number;
  /** "quality" | "speed" | "strength" | "draft" heuristics from the name */
  family: string;
  wallLoops: number;
  topLayers: number;
  bottomLayers: number;
  infillDensity: number;
  infillPattern: string;
  outerWallSpeed: number;
  supportEnabled: boolean;
  compatiblePrinters: string[];
}

export interface FilamentProfile {
  name: string;
  /** Bambu SKU (== AMS tray_info_idx), e.g. GFA00 */
  id: string;
  type: string;
  vendor: string;
  /** Short display name without the "@BBL ..." suffix */
  label: string;
  nozzleTemp: number;
  nozzleTempInitial: number;
  bedTemp: { cool: number; eng: number; hot: number; textured: number; supertack?: number };
  nozzleTempRange: [number, number];
  fanMax: number;
  fanMin: number;
  maxVolumetricSpeed: number;
  flowRatio: number;
  density: number;
  chamberTemp?: number;
  isSupport: boolean;
  isSoluble: boolean;
  compatiblePrinters: string[];
}

type Category = "machine" | "process" | "filament";

interface Loaded {
  name: string;
  file: string;
  raw: Record<string, unknown>;
  flat: Record<string, unknown>;
}

const num = (v: unknown, d = 0): number => {
  const s = Array.isArray(v) ? v[0] : v;
  const n = parseFloat(String(s ?? ""));
  return Number.isFinite(n) ? n : d;
};
const str = (v: unknown, d = ""): string => {
  const s = Array.isArray(v) ? v[0] : v;
  return s === undefined || s === null ? d : String(s);
};
const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

export class ProfileCatalog {
  private cli: string;
  private cache = new Map<Category, Loaded[]>();
  constructor(cli?: string) {
    this.cli = cli ?? findSlicerCli();
  }

  get cliPath() {
    return this.cli;
  }

  private loadAll(category: Category): Loaded[] {
    const cached = this.cache.get(category);
    if (cached) return cached;
    const out: Loaded[] = [];
    for (const root of profileRoots(this.cli)) {
      const dir = path.join(root, category);
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith(".json")) continue;
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(dir, entry), "utf8"));
          if (raw.instantiation === "false") continue;
          if (!raw.name || raw.type !== category) continue;
          const flat = flattenProfileTree(this.cli, category, raw, 0);
          out.push({ name: raw.name, file: path.join(dir, entry), raw, flat });
        } catch {
          /* skip unreadable */
        }
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    this.cache.set(category, out);
    return out;
  }

  machines(): MachineProfile[] {
    return this.loadAll("machine")
      .filter((m) => m.flat.printer_model)
      .map((m) => {
        const area = arr(m.flat.printable_area);
        const xs = area.map((p) => num(p.split("x")[0]));
        const ys = area.map((p) => num(p.split("x")[1]));
        return {
          name: m.name,
          model: str(m.flat.printer_model),
          nozzle: str(m.flat.printer_variant ?? m.flat.nozzle_diameter),
          bedSize: { x: Math.max(0, ...xs), y: Math.max(0, ...ys), z: num(m.flat.printable_height) },
          defaultProcess: str(m.flat.default_print_profile) || undefined,
          defaultFilaments: arr(m.flat.default_filament_profile),
        };
      });
  }

  machine(name: string): MachineProfile | undefined {
    return this.machines().find((m) => m.name === name);
  }

  processes(machineName?: string): ProcessProfile[] {
    return this.loadAll("process")
      .map((p) => ({
        name: p.name,
        layerHeight: num(p.flat.layer_height),
        family: familyOf(p.name),
        wallLoops: num(p.flat.wall_loops),
        topLayers: num(p.flat.top_shell_layers),
        bottomLayers: num(p.flat.bottom_shell_layers),
        infillDensity: num(p.flat.sparse_infill_density),
        infillPattern: str(p.flat.sparse_infill_pattern),
        outerWallSpeed: num(p.flat.outer_wall_speed),
        supportEnabled: str(p.flat.enable_support) === "1",
        compatiblePrinters: arr(p.flat.compatible_printers),
      }))
      .filter((p) => !machineName || p.compatiblePrinters.includes(machineName))
      .sort((a, b) => a.layerHeight - b.layerHeight || a.name.localeCompare(b.name));
  }

  filaments(machineName?: string): FilamentProfile[] {
    return this.loadAll("filament")
      .map((f) => ({
        name: f.name,
        id: str(f.raw.filament_id ?? f.flat.filament_id),
        type: str(f.flat.filament_type),
        vendor: str(f.flat.filament_vendor),
        label: f.name.replace(/\s*@BBL.*$/, ""),
        nozzleTemp: num(f.flat.nozzle_temperature),
        nozzleTempInitial: num(f.flat.nozzle_temperature_initial_layer),
        bedTemp: {
          cool: num(f.flat.cool_plate_temp),
          eng: num(f.flat.eng_plate_temp),
          hot: num(f.flat.hot_plate_temp),
          textured: num(f.flat.textured_plate_temp),
          supertack: num(f.flat.supertack_plate_temp),
        },
        nozzleTempRange: [num(f.flat.nozzle_temperature_range_low), num(f.flat.nozzle_temperature_range_high)] as [number, number],
        fanMax: num(f.flat.fan_max_speed),
        fanMin: num(f.flat.fan_min_speed),
        maxVolumetricSpeed: num(f.flat.filament_max_volumetric_speed),
        flowRatio: num(f.flat.filament_flow_ratio, 1),
        density: num(f.flat.filament_density),
        chamberTemp: num(f.flat.chamber_temperatures) || undefined,
        isSupport: str(f.flat.filament_is_support) === "1",
        isSoluble: str(f.flat.filament_soluble) === "1",
        compatiblePrinters: arr(f.flat.compatible_printers),
      }))
      .filter((f) => !machineName || f.compatiblePrinters.includes(machineName));
  }

  /** SKU -> best filament profile for a machine (exact machine variant preferred). */
  filamentBySku(sku: string, machineName?: string): FilamentProfile | undefined {
    const all = this.filaments(machineName).filter((f) => f.id === sku);
    if (all.length === 0) return undefined;
    if (machineName) {
      const exact = all.find((f) => f.name.includes(machineName.replace("Bambu Lab ", "")));
      if (exact) return exact;
    }
    return all[0];
  }

  /** SKU -> display name across every vendor profile (not machine-filtered). */
  skuNames(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const f of this.loadAll("filament")) {
      const id = str(f.raw.filament_id ?? f.flat.filament_id);
      if (id && !map[id]) map[id] = f.name.replace(/\s*@BBL.*$/, "");
    }
    return map;
  }

  /** Full flattened key/value config for a profile (for the "advanced" editor). */
  flatConfig(category: Category, name: string): Record<string, unknown> | undefined {
    return this.loadAll(category).find((p) => p.name === name)?.flat;
  }
}

function familyOf(name: string): string {
  const n = name.toLowerCase();
  if (n.includes("strength")) return "strength";
  if (n.includes("draft")) return "draft";
  if (n.includes("high quality") || n.includes("extra fine") || n.includes("fine")) return "quality";
  if (n.includes("optimal") || n.includes("standard")) return "standard";
  return "other";
}
