/**
 * Scenario presets: a user-facing "what is this print for?" choice that maps
 * to a BambuStudio process profile plus a handful of overrides. Filament
 * temperatures/fans come from the filament profile. PETG process defaults
 * are resolved separately, before explicit user overrides.
 */

export interface ScenarioPreset {
  id: string;
  name: string;
  description: string;
  /** Emoji-free short tag shown in the UI */
  tag: string;
  /** Base process profile name (X1C profiles are shared by P1S/P1P/X1/A1) */
  process: string;
  overrides: Record<string, string | number | boolean>;
  /** Rough relative time vs. Standard = 1.0, for the UI hint */
  timeFactor: number;
  materialTuning?: "PETG";
}

export const SCENARIO_PRESETS: ScenarioPreset[] = [
  {
    id: "draft",
    name: "快速草稿",
    tag: "0.28mm",
    description: "验证尺寸与装配，最快出件；表面粗糙",
    process: "0.28mm Extra Draft @BBL X1C",
    overrides: { sparse_infill_density: "10%", sparse_infill_pattern: "grid", wall_loops: 2, top_shell_layers: 3, bottom_shell_layers: 2 },
    timeFactor: 0.6,
  },
  {
    id: "standard",
    name: "标准",
    tag: "0.20mm",
    description: "日常通用，速度与质量平衡（Bambu 默认）",
    process: "0.20mm Standard @BBL X1C",
    overrides: {},
    timeFactor: 1.0,
  },
  {
    id: "visual",
    name: "外观件",
    tag: "0.12mm",
    description: "细腻表面与层纹更浅，适合展示品、手办",
    process: "0.12mm High Quality @BBL X1C",
    overrides: { sparse_infill_density: "15%", sparse_infill_pattern: "gyroid", seam_position: "back", ironing_type: "top" },
    timeFactor: 2.2,
  },
  {
    id: "strength",
    name: "功能件 / 高强度",
    tag: "0.20mm · 4 壁",
    description: "更多壁厚与填充，适合支架、卡扣、受力件",
    process: "0.20mm Strength @BBL X1C",
    overrides: { wall_loops: 4, sparse_infill_density: "30%", sparse_infill_pattern: "gyroid", top_shell_layers: 5, bottom_shell_layers: 4 },
    timeFactor: 1.7,
  },
  {
    id: "miniature",
    name: "精细小件",
    tag: "0.08mm",
    description: "极细层高，小尺寸模型细节最大化",
    process: "0.08mm High Quality @BBL X1C",
    overrides: { sparse_infill_density: "15%", sparse_infill_pattern: "gyroid", wall_loops: 3 },
    timeFactor: 3.2,
  },
];

export function presetById(id: string): ScenarioPreset | undefined {
  return SCENARIO_PRESETS.find((p) => p.id === id);
}

/** Material defaults for scenario prints, not imported/custom project settings. */
export function tunePetgPreset(
  preset: ScenarioPreset,
  filamentTypes: string[],
  processConfig: Record<string, unknown>,
  layerHeight?: unknown,
): ScenarioPreset {
  // Unknown or mixed model materials need their own process decision. Dedicated
  // support filaments are removed by the caller, using catalog metadata.
  if (!filamentTypes.length || !filamentTypes.every((t) => /^PETG(?:-(?:CF|GF))?$/i.test(t.trim()))) return preset;
  const base = { ...processConfig, ...preset.overrides };
  const number = (v: unknown, fallback: number) => {
    const n = parseFloat(String(Array.isArray(v) ? v[0] : v));
    return Number.isFinite(n) ? n : fallback;
  };
  const height = number(layerHeight, number(base.layer_height, 0.2));
  const topThickness = Math.max(1, number(base.top_shell_thickness, 0));
  const overrides: ScenarioPreset["overrides"] = {
    ...preset.overrides,
    ironing_type: "no ironing",
    seam_position: "aligned",
    top_surface_pattern: "monotonicline",
    top_shell_thickness: topThickness,
    top_shell_layers: Math.max(number(base.top_shell_layers, 0), Math.ceil(topThickness / (height > 0 ? height : 0.2) - 1e-8)),
    wall_loops: Math.max(3, number(base.wall_loops, 0)),
    sparse_infill_density: `${Math.max(20, number(base.sparse_infill_density, 0))}%`,
    sparse_infill_pattern: "gyroid",
    support_interface_top_layers: Math.max(3, number(base.support_interface_top_layers, 0)),
    support_interface_spacing: Math.min(0.3, number(base.support_interface_spacing, 0.3)),
    support_top_z_distance: Math.max(0.2, height, number(base.support_top_z_distance, 0)),
  };
  // Keep a slower process setting; these are caps, not a request to speed it up.
  const caps = {
    outer_wall_speed: 50, top_surface_speed: 50, inner_wall_speed: 120,
    sparse_infill_speed: 140, internal_solid_infill_speed: 130, gap_infill_speed: 60,
    bridge_speed: 25, initial_layer_speed: 30, initial_layer_infill_speed: 55,
    outer_wall_acceleration: 1000, top_surface_acceleration: 1000,
    support_speed: 80, support_interface_speed: 40,
  };
  for (const [key, cap] of Object.entries(caps)) {
    const current = number(base[key], cap);
    overrides[key] = current > 0 ? Math.min(current, cap) : cap;
  }
  return { ...preset, overrides, materialTuning: "PETG",
    description: preset.id === "standard" ? "PETG 日常通用，兼顾表面质量与打印时间" : preset.description };
}

/** Knobs exposed for "fine tuning" on top of a preset, with the config keys they map to. */
export const TUNABLE_SETTINGS = [
  { key: "layer_height", label: "层高", unit: "mm", type: "select", options: ["0.08", "0.12", "0.16", "0.20", "0.24", "0.28"] },
  { key: "sparse_infill_density", label: "填充密度", unit: "%", type: "range", min: 0, max: 100, step: 5 },
  { key: "sparse_infill_pattern", label: "填充图案", type: "select", options: ["grid", "gyroid", "cubic", "zig-zag", "triangles", "tri-hexagon", "honeycomb", "adaptivecubic", "lightning", "crosshatch"] },
  { key: "wall_loops", label: "壁数", type: "range", min: 1, max: 8, step: 1 },
  { key: "top_shell_layers", label: "顶层数", type: "range", min: 0, max: 24, step: 1 },
  { key: "bottom_shell_layers", label: "底层数", type: "range", min: 0, max: 12, step: 1 },
  { key: "enable_support", label: "支撑", type: "toggle" },
  { key: "support_type", label: "支撑类型", type: "select", options: ["normal(auto)", "tree(auto)", "normal(manual)", "tree(manual)"] },
  { key: "brim_type", label: "Brim", type: "select", options: ["auto_brim", "no_brim", "outer_only", "outer_and_inner"] },
  { key: "seam_position", label: "接缝位置", type: "select", options: ["aligned", "back", "nearest", "random"] },
  { key: "ironing_type", label: "熨烫", type: "select", options: ["no ironing", "top", "topmost"] },
  { key: "enable_prime_tower", label: "擦料塔", type: "toggle" },
] as const;

/** Bed plate types as the firmware/slicer name them. */
export const BED_TYPES = [
  { id: "textured_plate", cli: "Textured PEI Plate", label: "纹理 PEI 板（P1S 标配）" },
  { id: "hot_plate", cli: "High Temp Plate", label: "高温板 / 光面 PEI" },
  { id: "cool_plate", cli: "Cool Plate", label: "低温板" },
  { id: "eng_plate", cli: "Engineering Plate", label: "工程板" },
  { id: "supertack_plate", cli: "Cool Plate (SuperTack)", label: "SuperTack 低温板" },
] as const;
