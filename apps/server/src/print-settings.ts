import { z } from "zod";
import { BED_TYPES, SCENARIO_PRESETS, TUNABLE_SETTINGS } from "@bambu-web/core";

export const DEFAULT_PRINT_SETTINGS = {
  presetId: "standard", bedType: "textured_plate",
  overrides: {} as Record<string, string | number | boolean>,
  trayGlobal: null as number | null,
};

export const printSettingsPatch = z.object({
  presetId: z.string().refine((id) => SCENARIO_PRESETS.some((p) => p.id === id), "未知的场景预设").optional(),
  bedType: z.string().refine((id) => BED_TYPES.some((b) => b.id === id), "未知的打印板").optional(),
  overrides: z.record(z.union([z.string().max(80), z.number().finite(), z.boolean()]))
    .superRefine((values, ctx) => {
      for (const [key, value] of Object.entries(values)) {
        const setting = TUNABLE_SETTINGS.find((t) => t.key === key);
        let valid = !!setting;
        if (setting?.type === "select") valid = (setting.options as readonly string[]).includes(String(value));
        if (setting?.type === "toggle") valid = [true, false, "1", "0", 1, 0].includes(value);
        if (setting?.type === "range") {
          const n = Number(String(value).replace(/%$/, ""));
          valid = typeof value !== "boolean" && String(value).trim() !== "" && Number.isFinite(n) && n >= setting.min && n <= setting.max;
        }
        if (!valid) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "无效的微调参数" });
      }
    }).optional(),
  trayGlobal: z.number().int().min(0).max(254).nullable().optional(),
}).strict();
