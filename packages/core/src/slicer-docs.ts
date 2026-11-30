/**
 * Curated documentation for the BambuStudio settings that matter in
 * practice, so callers (and LLMs) can check formats/enums before slicing.
 * Enum values and validation rules were extracted from upstream
 * PrintConfig.cpp (02.08) and verified against the CLI where noted.
 *
 * The recurring traps this exists to prevent:
 *  - enum values are CONFIG names, not GUI labels ("zig-zag" is shown as
 *    "Rectilinear" in the GUI);
 *  - 100% sparse infill only validates with top-surface-capable patterns;
 *  - per-filament keys must be arrays with one entry per filament slot.
 */

export const TOP_SURFACE_CAPABLE_PATTERNS = [
  "concentric",
  "zig-zag",
  "monotonic",
  "monotonicline",
  "alignedrectilinear",
  "hilbertcurve",
  "archimedeanchords",
  "octagramspiral",
];

export const SPARSE_INFILL_PATTERNS = [
  "concentric",
  "zig-zag",
  "grid",
  "line",
  "cubic",
  "triangles",
  "tri-hexagon",
  "gyroid",
  "honeycomb",
  "adaptivecubic",
  "alignedrectilinear",
  "3dhoneycomb",
  "hilbertcurve",
  "archimedeanchords",
  "octagramspiral",
  "supportcubic",
  "lightning",
  "crosshatch",
  "zigzag",
  "crosszag",
  "lockedzag",
  "2dlattice",
];

export interface SettingDoc {
  key: string;
  category: string;
  type: string;
  description: string;
  values?: string[];
  example?: string;
  notes?: string;
  /** GUI labels / common wrong spellings that should resolve to this key */
  aliases?: string[];
}

export const FORMAT_RULES = `General format rules for overrides (Bambu config JSON conventions):
- Scalars are strings: {"layer_height": "0.2"} (raw numbers are auto-converted)
- Booleans are "1"/"0"
- Percentages keep the % sign: {"sparse_infill_density": "20%"}
- Per-filament keys are ARRAYS, one entry per project filament slot: {"nozzle_temperature": ["220"]}
- Enum values use CONFIG names, not GUI labels (GUI "Rectilinear" = config "zig-zag")`;

export const SETTING_DOCS: SettingDoc[] = [
  // --- Quality ---
  {
    key: "layer_height",
    category: "Quality",
    type: "float mm",
    description: "Layer height. Typical range 0.08–0.28 for a 0.4 nozzle (max ~0.7× nozzle diameter).",
    example: '"0.2"',
  },
  {
    key: "initial_layer_print_height",
    category: "Quality",
    type: "float mm",
    description: "First layer height.",
    example: '"0.2"',
    aliases: ["first_layer_height"],
  },
  {
    key: "seam_position",
    category: "Quality",
    type: "enum",
    description: "Where the layer seam is placed.",
    values: ["nearest", "aligned", "back", "random"],
  },
  {
    key: "ironing_type",
    category: "Quality",
    type: "enum",
    description: "Iron top surfaces with hot nozzle passes for a smooth finish.",
    values: ["no ironing", "top", "topmost", "solid"],
    notes: 'Value "no ironing" contains a space.',
  },
  {
    key: "wall_generator",
    category: "Quality",
    type: "enum",
    description: "Wall path generator. Arachne handles variable-width walls / thin features better.",
    values: ["classic", "arachne"],
  },
  {
    key: "xy_hole_compensation",
    category: "Quality",
    type: "float mm",
    description: "Grow/shrink holes in XY to fix dimensional accuracy.",
    example: '"0.05"',
  },
  {
    key: "xy_contour_compensation",
    category: "Quality",
    type: "float mm",
    description: "Grow/shrink outer contours in XY.",
  },
  {
    key: "elefant_foot_compensation",
    category: "Quality",
    type: "float mm",
    description: "Shrink first layer contours to counter elephant foot. Note the upstream key really is spelled 'elefant'.",
    example: '"0.15"',
    aliases: ["elephant_foot_compensation"],
  },

  // --- Strength ---
  {
    key: "wall_loops",
    category: "Strength",
    type: "int",
    description: "Number of perimeter walls.",
    example: '"3"',
    aliases: ["perimeters", "wall_count"],
  },
  {
    key: "top_shell_layers",
    category: "Strength",
    type: "int",
    description: "Solid layers on top surfaces.",
    aliases: ["top_solid_layers"],
  },
  {
    key: "bottom_shell_layers",
    category: "Strength",
    type: "int",
    description: "Solid layers on bottom surfaces.",
    aliases: ["bottom_solid_layers"],
  },
  {
    key: "sparse_infill_density",
    category: "Strength",
    type: "percent",
    description: "Infill density, 0–100.",
    example: '"20%" (or "100%" for solid)',
    notes:
      "100% is only valid when sparse_infill_pattern is one of: " +
      TOP_SURFACE_CAPABLE_PATTERNS.join(", ") +
      ". slice_model auto-switches the pattern to zig-zag when you ask for 100% with an incompatible pattern.",
    aliases: ["fill_density", "infill_density", "infill"],
  },
  {
    key: "sparse_infill_pattern",
    category: "Strength",
    type: "enum",
    description: "Infill pattern.",
    values: SPARSE_INFILL_PATTERNS,
    notes:
      'GUI label "Rectilinear" = config value "zig-zag" (there is no "rectilinear" value; slice_model auto-corrects it). ' +
      "At 100% density only these validate: " +
      TOP_SURFACE_CAPABLE_PATTERNS.join(", ") +
      ".",
    aliases: ["fill_pattern", "infill_pattern", "rectilinear"],
  },
  {
    key: "top_surface_pattern",
    category: "Strength",
    type: "enum",
    description: "Pattern for top surfaces.",
    values: TOP_SURFACE_CAPABLE_PATTERNS,
    notes: 'GUI "Rectilinear" = "zig-zag".',
  },
  {
    key: "bottom_surface_pattern",
    category: "Strength",
    type: "enum",
    description: "Pattern for bottom surfaces.",
    values: TOP_SURFACE_CAPABLE_PATTERNS,
  },

  // --- Speed ---
  {
    key: "outer_wall_speed",
    category: "Speed",
    type: "float mm/s",
    description: "Outer wall speed (drives surface quality).",
    example: '"200"',
  },
  {
    key: "inner_wall_speed",
    category: "Speed",
    type: "float mm/s",
    description: "Inner wall speed.",
  },
  {
    key: "sparse_infill_speed",
    category: "Speed",
    type: "float mm/s",
    description: "Sparse infill speed.",
  },
  {
    key: "initial_layer_speed",
    category: "Speed",
    type: "float mm/s",
    description: "First layer speed (lower = better adhesion).",
    example: '"50"',
  },
  {
    key: "travel_speed",
    category: "Speed",
    type: "float mm/s",
    description: "Non-printing move speed.",
  },

  // --- Support ---
  {
    key: "enable_support",
    category: "Support",
    type: "bool",
    description: "Generate supports.",
    example: '"1"',
  },
  {
    key: "support_type",
    category: "Support",
    type: "enum",
    description: "Support structure family. The (auto)/(manual) suffix is part of the value.",
    values: ["normal(auto)", "tree(auto)", "normal(manual)", "tree(manual)"],
    notes: 'GUI "Tree" auto supports = "tree(auto)". Plain "tree" or "normal" are invalid.',
  },
  {
    key: "support_style",
    category: "Support",
    type: "enum",
    description: "Support style refinement.",
    values: ["default", "grid", "snug", "tree_slim", "tree_strong", "tree_hybrid", "tree_organic"],
  },
  {
    key: "support_threshold_angle",
    category: "Support",
    type: "int degrees",
    description: "Overhang angle above which support is generated.",
    example: '"30"',
    aliases: ["support_angle"],
  },
  {
    key: "support_on_build_plate_only",
    category: "Support",
    type: "bool",
    description: "Only generate supports that stand on the build plate.",
  },
  {
    key: "raft_layers",
    category: "Support",
    type: "int",
    description: "Number of raft layers (0 = no raft).",
  },

  // --- Adhesion ---
  {
    key: "brim_type",
    category: "Adhesion",
    type: "enum",
    description: "Brim generation mode.",
    values: ["auto_brim", "brim_ears", "outer_only", "inner_only", "outer_and_inner", "no_brim"],
    aliases: ["brim"],
  },
  {
    key: "brim_width",
    category: "Adhesion",
    type: "float mm",
    description: "Manual brim width (used with outer_only etc.).",
    example: '"5"',
  },
  {
    key: "skirt_loops",
    category: "Adhesion",
    type: "int",
    description: "Number of skirt loops.",
  },

  // --- Filament (per-filament arrays) ---
  {
    key: "filament_colour",
    category: "Filament",
    type: "array of #RRGGBB",
    description: "Project filament colors — this is what AMS auto-mapping matches against tray colors.",
    example: '["#FFFFFF"]',
    aliases: ["filament_color"],
  },
  {
    key: "filament_type",
    category: "Filament",
    type: "array of enum",
    description: "Material type per slot — matched against AMS tray material.",
    values: ["PLA", "ABS", "ASA", "ASA-CF", "PETG", "PCTG", "TPU", "TPU-AMS", "PC", "PA", "PA-CF", "PA-GF", "PA6-CF", "PLA-CF", "PET-CF", "PETG-CF", "PVA", "HIPS", "PLA-AERO", "PPS", "PPS-CF", "PPA-CF", "PPA-GF", "ABS-GF", "ASA-AERO", "PE"],
    example: '["PLA"]',
  },
  {
    key: "nozzle_temperature",
    category: "Filament",
    type: "array of int °C",
    description: "Print temperature per filament.",
    example: '["220"]',
    aliases: ["temperature", "print_temperature"],
  },
  {
    key: "nozzle_temperature_initial_layer",
    category: "Filament",
    type: "array of int °C",
    description: "First layer nozzle temperature per filament.",
  },
  {
    key: "textured_plate_temp",
    category: "Filament",
    type: "array of int °C",
    description: "Bed temperature on Textured PEI Plate. Sibling keys: cool_plate_temp, eng_plate_temp, hot_plate_temp, supertack_plate_temp, and *_initial_layer variants of each.",
    example: '["55"]',
    aliases: ["bed_temperature", "cool_plate_temp", "eng_plate_temp", "hot_plate_temp", "supertack_plate_temp"],
  },
  {
    key: "filament_flow_ratio",
    category: "Filament",
    type: "array of float",
    description: "Extrusion flow ratio per filament.",
    example: '["0.98"]',
    aliases: ["flow_ratio", "extrusion_multiplier"],
  },
  {
    key: "filament_max_volumetric_speed",
    category: "Filament",
    type: "array of float mm³/s",
    description: "Volumetric speed cap per filament — the real speed limiter on Bambu machines.",
    example: '["21"]',
  },
  {
    key: "fan_max_speed",
    category: "Filament",
    type: "array of percent",
    description: "Part cooling fan maximum. Sibling: fan_min_speed.",
    example: '["100"]',
    aliases: ["fan_min_speed", "fan_speed"],
  },
  {
    key: "overhang_fan_speed",
    category: "Filament",
    type: "array of percent",
    description: "Fan speed forced on overhangs.",
  },

  // --- Multi-material / other ---
  {
    key: "enable_prime_tower",
    category: "Other",
    type: "bool",
    description: "Prime tower for multi-color prints (reduces color bleed).",
    aliases: ["prime_tower", "wipe_tower"],
  },
  {
    key: "prime_tower_width",
    category: "Other",
    type: "float mm",
    description: "Prime tower width.",
  },
  {
    key: "timelapse_type",
    category: "Other",
    type: "enum",
    description: "0 = traditional, 1 = smooth (toolhead parks each layer).",
    values: ["0", "1"],
  },

  // --- Quality (extended) ---
  {
    key: "spiral_mode",
    category: "Quality",
    type: "bool",
    description: "Vase mode: continuous single-wall spiral. Forces 1 wall, 0 top layers, 0% infill; only works with a single object per plate.",
    aliases: ["vase_mode"],
  },
  {
    key: "fuzzy_skin",
    category: "Quality",
    type: "enum",
    description: "Randomly jitter outer wall for a rough textured surface.",
    values: ["none", "external", "all", "allwalls", "disabled_fuzzy"],
    notes: "Tune with fuzzy_skin_thickness (mm) and fuzzy_skin_point_distance (mm).",
    aliases: ["fuzzy_skin_thickness", "fuzzy_skin_point_distance"],
  },
  {
    key: "top_one_wall_type",
    category: "Quality",
    type: "enum",
    description: "Use only one wall on top surfaces so infill fills the visible area better.",
    values: ["not apply", "all top", "topmost"],
    notes: "Sibling: only_one_wall_first_layer (bool) for the first layer.",
    aliases: ["only_one_wall_top", "only_one_wall_first_layer"],
  },
  {
    key: "detect_thin_wall",
    category: "Quality",
    type: "bool",
    description: "Detect and print single-line thin walls that would otherwise be dropped.",
  },
  {
    key: "resolution",
    category: "Quality",
    type: "float mm",
    description: "G-code path resolution; lower = more detail and bigger files.",
    example: '"0.012"',
  },
  {
    key: "ironing_speed",
    category: "Quality",
    type: "float mm/s",
    description: "Speed of ironing passes.",
    notes: "Siblings: ironing_flow (percent, e.g. \"10%\"), ironing_spacing (mm). Enable via ironing_type.",
    aliases: ["ironing_flow", "ironing_spacing"],
  },
  {
    key: "line_width",
    category: "Quality",
    type: "float mm",
    description: "Default extrusion line width. Per-feature variants: outer_wall_line_width, inner_wall_line_width, top_surface_line_width, sparse_infill_line_width, initial_layer_line_width.",
    example: '"0.42"',
    aliases: [
      "outer_wall_line_width",
      "inner_wall_line_width",
      "top_surface_line_width",
      "sparse_infill_line_width",
      "initial_layer_line_width",
    ],
  },

  // --- Strength (extended) ---
  {
    key: "top_shell_thickness",
    category: "Strength",
    type: "float mm",
    description: "Minimum top shell thickness — the slicer uses max(layers, thickness). Sibling: bottom_shell_thickness.",
    example: '"1.0"',
    aliases: ["bottom_shell_thickness"],
  },
  {
    key: "infill_direction",
    category: "Strength",
    type: "float degrees",
    description: "Angle of the infill pattern.",
    example: '"45"',
  },
  {
    key: "infill_combination",
    category: "Strength",
    type: "bool",
    description: "Combine several sparse infill layers into thicker extrusions to save time.",
  },
  {
    key: "minimum_sparse_infill_area",
    category: "Strength",
    type: "float mm²",
    description: "Sparse areas smaller than this become solid infill.",
  },
  {
    key: "internal_solid_infill_pattern",
    category: "Strength",
    type: "enum",
    description: "Pattern for internal solid infill (same value set as top_surface_pattern).",
  },
  {
    key: "wall_sequence",
    category: "Strength",
    type: "enum",
    description: "Wall printing order. inner-outer-inner gives the best outer surface + strength balance.",
    values: ["inner wall/outer wall", "outer wall/inner wall", "inner-outer-inner wall"],
    notes: "Values contain spaces and slashes — pass them exactly. Sibling: is_infill_first (bool).",
    aliases: ["wall_infill_order", "is_infill_first", "wall_order"],
  },
  {
    key: "print_sequence",
    category: "Strength",
    type: "enum",
    description: "Print all objects layer-by-layer, or finish each object before starting the next.",
    values: ["by layer", "by object"],
    notes: '"by object" needs clearance between objects (toolhead collision risk is validated by the slicer).',
  },

  // --- Speed (extended) ---
  {
    key: "bridge_speed",
    category: "Speed",
    type: "float mm/s",
    description: "Speed for bridging extrusions. Sibling: bridge_flow (ratio).",
    aliases: ["bridge_flow"],
  },
  {
    key: "gap_infill_speed",
    category: "Speed",
    type: "float mm/s",
    description: "Speed for gap fill between walls.",
  },
  {
    key: "default_acceleration",
    category: "Speed",
    type: "float mm/s²",
    description: "Default print acceleration. Per-feature variants: outer_wall_acceleration, initial_layer_acceleration, travel_acceleration.",
    example: '"6000"',
    aliases: [
      "outer_wall_acceleration",
      "initial_layer_acceleration",
      "travel_acceleration",
    ],
  },

  // --- Support (extended) ---
  {
    key: "support_interface_top_layers",
    category: "Support",
    type: "int",
    description: "Dense interface layers between support and model top. Sibling: support_interface_bottom_layers.",
    example: '"3"',
    aliases: ["support_interface_bottom_layers"],
  },
  {
    key: "support_top_z_distance",
    category: "Support",
    type: "float mm",
    description: "Gap between support and model (bigger = easier removal, worse surface). Sibling: support_bottom_z_distance.",
    example: '"0.2"',
    aliases: ["support_bottom_z_distance", "support_z_distance"],
  },
  {
    key: "support_interface_spacing",
    category: "Support",
    type: "float mm",
    description: "Line spacing of the support interface (0 = solid).",
  },
  {
    key: "support_expansion",
    category: "Support",
    type: "float mm",
    description: "Expand/shrink support regions horizontally.",
  },
  {
    key: "tree_support_branch_angle",
    category: "Support",
    type: "float degrees",
    description: "Max branch angle for tree supports. Sibling: tree_support_wall_count (int).",
    aliases: ["tree_support_wall_count"],
  },
  {
    key: "support_interface_filament",
    category: "Support",
    type: "int (1-based filament id, 0 = default)",
    description: "Which project filament prints the support interface — set to a PVA/soluble slot for dissolvable interfaces. Sibling: support_filament for the support body.",
    aliases: ["support_filament"],
  },

  // --- Adhesion (extended) ---
  {
    key: "skirt_distance",
    category: "Adhesion",
    type: "float mm",
    description: "Distance from skirt to the model. Sibling: skirt_height (int layers).",
    aliases: ["skirt_height"],
  },
  {
    key: "brim_object_gap",
    category: "Adhesion",
    type: "float mm",
    description: "Gap between brim and object (easier brim removal).",
    example: '"0.1"',
  },

  // --- Filament / cooling (extended, per-filament arrays) ---
  {
    key: "slow_down_layer_time",
    category: "Filament",
    type: "array of int seconds",
    description: "If a layer prints faster than this, slow down for cooling. Sibling: slow_down_min_speed.",
    example: '["8"]',
    aliases: ["slow_down_min_speed", "minimum_layer_time"],
  },
  {
    key: "close_fan_the_first_x_layers",
    category: "Filament",
    type: "array of int",
    description: "Disable part cooling fan for the first N layers (adhesion).",
    example: '["1"]',
  },
  {
    key: "chamber_temperatures",
    category: "Filament",
    type: "array of int °C",
    description: "Target chamber temperature per filament (0 = off; only machines with chamber heater honor it).",
    aliases: ["chamber_temperature"],
  },
  {
    key: "enable_pressure_advance",
    category: "Filament",
    type: "array of bool",
    description: "Enable manual pressure advance. Sibling: pressure_advance (array of float, e.g. 0.02).",
    example: '["1"]',
    aliases: ["pressure_advance"],
  },
  {
    key: "filament_soluble",
    category: "Filament",
    type: "array of bool",
    description: "Mark a filament as soluble (affects support interface logic).",
  },
  {
    key: "flush_multiplier",
    category: "Filament",
    type: "array of float",
    description: "Scale purge/flush volumes on color change (multi-color prints).",
    example: '["0.8"]',
    aliases: ["flush_volumes"],
  },

  // --- Tool parameters (not settings keys) ---
  {
    key: "bed_type (slice_model parameter)",
    category: "Tool parameters",
    type: "enum (display name)",
    description: "Build plate used when slicing (--curr-bed-type). Uses Studio DISPLAY names (the web console's plate ids such as textured_plate are accepted too), unlike the print-side bed_type.",
    values: ["Textured PEI Plate", "High Temp Plate", "Cool Plate", "Engineering Plate", "Cool Plate (SuperTack)"],
    example: '"Textured PEI Plate"',
  },
  {
    key: "bed_type (start_print/print_sd_file parameter)",
    category: "Tool parameters",
    type: "enum (firmware name)",
    description: "Plate type sent with the print command. Uses firmware enum names, unlike the slicing-side bed_type.",
    values: ["auto", "cool_plate", "eng_plate", "hot_plate", "textured_plate"],
  },
];

/** Search docs by key, alias, or description substring (case-insensitive). */
export function searchSettingDocs(query?: string): SettingDoc[] {
  if (!query || !query.trim()) return SETTING_DOCS;
  const q = query.trim().toLowerCase();
  return SETTING_DOCS.filter(
    (d) =>
      d.key.toLowerCase().includes(q) ||
      d.aliases?.some((a) => a.toLowerCase().includes(q)) ||
      d.category.toLowerCase() === q ||
      d.description.toLowerCase().includes(q) ||
      d.values?.some((v) => v.toLowerCase() === q),
  );
}

export const RECOMMENDED_WORKFLOW = `Recommended slicing/printing workflow:
1. request_upload — get a one-time curl command, run it to put the local model into the server library (modelId)
2. list_slicer_profiles — find machine/process/filament profile names for the target printer
3. slicer_setting_docs "<key or topic>" — check key names, formats and enum values BEFORE composing overrides
4. slice_model — returns when done or after wait_seconds; keep polling get_slice_job for long slices
5. inspect_model slice_id=… — verify plates, filaments, time/weight estimates
6. plan_print — preview the filament→AMS-tray decision against the live inventory (no print started)
7. start_print — upload to the printer + start with automatic plate/MD5/AMS mapping`;

export function formatSettingDocs(docs: SettingDoc[], full: boolean): string {
  if (docs.length === 0) {
    return "No matching settings. Try a broader query, or call without a query to list everything.";
  }
  if (!full) {
    const byCategory = new Map<string, SettingDoc[]>();
    for (const d of docs) {
      const list = byCategory.get(d.category) ?? [];
      list.push(d);
      byCategory.set(d.category, list);
    }
    const lines: string[] = [RECOMMENDED_WORKFLOW, "", FORMAT_RULES, ""];
    for (const [category, list] of byCategory) {
      lines.push(`## ${category}`);
      for (const d of list) {
        lines.push(`- \`${d.key}\` (${d.type}) — ${d.description}`);
      }
      lines.push("");
    }
    lines.push("Query a specific key for enum values, examples and pitfalls.");
    return lines.join("\n");
  }
  const lines: string[] = [FORMAT_RULES, ""];
  for (const d of docs) {
    lines.push(`## \`${d.key}\``);
    lines.push(`- **Type:** ${d.type} | **Category:** ${d.category}`);
    lines.push(`- ${d.description}`);
    if (d.values) lines.push(`- **Valid values:** ${d.values.join(", ")}`);
    if (d.example) lines.push(`- **Example:** ${d.example}`);
    if (d.notes) lines.push(`- **Note:** ${d.notes}`);
    if (d.aliases) lines.push(`- **Also known as:** ${d.aliases.join(", ")}`);
    lines.push("");
  }
  return lines.join("\n");
}
