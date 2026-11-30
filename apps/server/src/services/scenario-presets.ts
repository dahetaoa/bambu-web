import { presetById, tunePetgPreset, type ProfileCatalog } from "@bambu-web/core";
import builtins from "../builtin-profiles.json" with { type: "json" };

/** Same material/profile resolution for the UI preview and actual slicing. */
export function resolvedScenarioPreset(
  catalog: ProfileCatalog | null,
  id: string,
  options: { filaments?: string[]; machine?: string; process?: string; layerHeight?: unknown } = {},
) {
  const preset = presetById(id);
  if (!preset) return undefined;
  const profiles = catalog?.filaments(options.machine) ?? builtins.filaments;
  const types = (options.filaments ?? []).flatMap((name) => {
    const profile = profiles.find((p) => p.name === name);
    return profile?.isSupport ? [] : [profile?.type ?? ""];
  });
  const process = options.process ?? preset.process;
  const config = catalog?.flatConfig("process", process)
    ?? (builtins.processConfigs as Record<string, Record<string, unknown>>)[process] ?? {};
  return tunePetgPreset(preset, types, config, options.layerHeight);
}
