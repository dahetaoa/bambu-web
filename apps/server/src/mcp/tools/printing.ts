import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { planPrint, startPrint, printSdFile } from "../../services/printing.js";
import { requireSlice } from "../../services/slicing.js";
import { resolvePrinter } from "../../services/printers.js";
import { formatDuration } from "../../util.js";
import { printerArg, run, type McpCtx } from "./common.js";

const planArgs = {
  printer: printerArg.describe("Target printer; defaults to the one the slice was made for (or the only printer)"),
  plate: z.number().int().min(1).optional().describe("Plate to print (1-based); default: the first plate with G-code"),
  use_ams: z.boolean().default(true).describe("false = print from the external spool"),
  ams_mapping: z.array(z.number().int()).optional().describe("Manual mapping, one tray per project filament slot (-1 unused, 0–15 AMS trays, 254 external). Omit for automatic matching by type/color/SKU"),
};
const printOptions = {
  bed_leveling: z.boolean().default(true),
  flow_cali: z.boolean().default(false),
  vibration_cali: z.boolean().default(false),
  layer_inspect: z.boolean().default(false),
  timelapse: z.boolean().default(false),
  bed_type: z.enum(["auto", "cool_plate", "eng_plate", "hot_plate", "textured_plate"]).default("auto").describe("Plate type sent with the print command (firmware names)"),
};

type PlanArgs = { printer?: string; plate?: number; use_ams: boolean; ams_mapping?: number[] };
type PrintArgs = PlanArgs & { bed_leveling: boolean; flow_cali: boolean; vibration_cali: boolean; layer_inspect: boolean; timelapse: boolean; bed_type: string };

const toOptions = (a: PrintArgs) => ({ bedLeveling: a.bed_leveling, flowCali: a.flow_cali, vibrationCali: a.vibration_cali, layerInspect: a.layer_inspect, timelapse: a.timelapse, bedType: a.bed_type });

export function registerPrintingTools(server: McpServer, m: McpCtx) {
  const { app } = m;

  /** Explicit printer > the slice's printer > the only printer (never "first of many"). */
  const printerFor = (ref: string | undefined, sliceId?: string) => {
    if (ref) return resolvePrinter(app.printers, ref).config.id;
    const bound = sliceId ? requireSlice(app, sliceId).printer_id : null;
    if (bound && app.printers.all().some((h) => h.config.id === bound)) return bound;
    return resolvePrinter(app.printers).config.id;
  };

  const planText = (p: { plate: { index: number; predictionSeconds?: number; weightGrams?: number }; mapping: number[]; summary: string }, printerName: string) =>
    [`打印机 ${printerName} · 板 ${p.plate.index} · 预计 ${p.plate.predictionSeconds ? formatDuration(p.plate.predictionSeconds) : "?"} · ${p.plate.weightGrams ?? "?"} g`, `ams_mapping [${p.mapping.join(", ")}]`, p.summary].join("\n");

  server.registerTool(
    "plan_print",
    {
      title: "Plan a print (dry run)",
      description: "Dry-run of start_print for a finished slice: selects the plate and matches each required filament (type, color, SKU) against the printer's live AMS / external spool, showing the resulting ams_mapping. Nothing is sent to the printer. Unmatchable filaments are reported instead of silently defaulting to tray 0 — then either re-slice with overrides.filament_colour set to a loaded tray's colour, or pass ams_mapping explicitly.",
      inputSchema: { slice_id: z.string(), ...planArgs },
      annotations: { readOnlyHint: true },
    },
    run(({ slice_id, ...a }: { slice_id: string } & PlanArgs) => {
      const p = planPrint(app, { sliceId: slice_id, printerId: printerFor(a.printer, slice_id), plate: a.plate, useAms: a.use_ams, amsMapping: a.ams_mapping });
      return `${planText(p, p.h.config.name)}\n\n确认无误后调用 start_print slice_id=${slice_id}。`;
    }),
  );

  server.registerTool(
    "start_print",
    {
      title: "Start a print",
      description: "Print a finished slice: the server uploads it to the printer (FTPS, /cache on P1/X1/A1, / on H2), derives plate, G-code MD5 and AMS mapping automatically, and starts it. Refuses when the printer is busy or a filament can't be matched safely — preview with plan_print. The job appears in the web console's history.",
      inputSchema: { slice_id: z.string(), ...planArgs, ...printOptions },
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    run(async ({ slice_id, ...a }: { slice_id: string } & PrintArgs) => {
      const r = await startPrint(app, { sliceId: slice_id, printerId: printerFor(a.printer, slice_id), plate: a.plate, useAms: a.use_ams, amsMapping: a.ams_mapping, ...toOptions(a) }, "mcp");
      return `已开始打印（记录 ${r.print.id}）\n${planText({ plate: r.plate, mapping: JSON.parse(r.print.params).amsMapping, summary: r.summary }, r.printer.config.name)}\n\n用 get_status / get_camera_snapshot 查看进度。`;
    }),
  );

  server.registerTool(
    "print_sd_file",
    {
      title: "Print a file on the SD card",
      description: "Start a sliced .3mf that is already on the printer's SD card (see list_sd_files), e.g. one sent earlier by Bambu Studio. Plate, MD5 and AMS mapping are derived from the file, as with start_print.",
      inputSchema: { path: z.string().describe("Absolute SD path, e.g. '/cache/part.3mf'"), ...planArgs, ...printOptions },
    },
    run(async ({ path, ...a }: { path: string } & PrintArgs) => {
      const r = await printSdFile(app, { printerId: printerFor(a.printer), path, plate: a.plate, useAms: a.use_ams, amsMapping: a.ams_mapping, ...toOptions(a) }, "mcp");
      return `已开始打印 ${path}（记录 ${r.print.id}）\n${planText({ plate: r.plate, mapping: JSON.parse(r.print.params).amsMapping, summary: r.summary }, r.printer.config.name)}`;
    }),
  );
}
