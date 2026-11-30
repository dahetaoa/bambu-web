import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { searchSettingDocs, formatSettingDocs, BED_TYPES } from "@bambu-web/core";
import { enqueueSlice, requireSlice, waitSlice } from "../../services/slicing.js";
import { resolvePrinter } from "../../services/printers.js";
import { httpError } from "../../services/context.js";
import { formatSlice } from "../format.js";
import { printerArg, run, type McpCtx } from "./common.js";

/** Stay under typical client tool timeouts (Claude Code ~60–120 s). */
const DEFAULT_WAIT = 50;
const MAX_WAIT = 110;

export function registerSlicingTools(server: McpServer, m: McpCtx) {
  const { app } = m;
  const describe = (id: string) => formatSlice(requireSlice(app, id), app.jobs.position(id));
  const catalog = () => {
    if (!app.catalog) throw httpError(503, "服务器未启用切片程序（BAMBU_STUDIO_CLI 不可用）");
    return app.catalog;
  };

  server.registerTool(
    "list_slicer_profiles",
    {
      title: "Slicer profiles",
      description: "List BambuStudio machine / process / filament profile names usable by slice_model. Pass machine to only list processes/filaments compatible with it.",
      inputSchema: {
        category: z.enum(["machine", "process", "filament"]),
        machine: z.string().optional().describe("e.g. 'Bambu Lab P1S 0.4 nozzle' — filter processes/filaments to this machine"),
        query: z.string().optional().describe("Case-insensitive substring filter, e.g. 'P1S', 'PLA', '0.20mm'"),
      },
      annotations: { readOnlyHint: true },
    },
    run(({ category, machine, query }: { category: "machine" | "process" | "filament"; machine?: string; query?: string }) => {
      const c = catalog();
      const q = query?.toLowerCase();
      const hit = (name: string) => !q || name.toLowerCase().includes(q);
      let lines: string[];
      if (category === "machine") {
        lines = c.machines().filter((x) => hit(x.name)).map((x) => `- ${x.name}（${x.bedSize.x}×${x.bedSize.y}×${x.bedSize.z} mm${x.defaultProcess ? `，默认工艺 ${x.defaultProcess}` : ""}）`);
      } else if (category === "process") {
        lines = c.processes(machine).filter((x) => hit(x.name)).map((x) => `- ${x.name}（层高 ${x.layerHeight}，${x.wallLoops} 圈墙，填充 ${x.infillDensity}% ${x.infillPattern}${x.supportEnabled ? "，支撑开" : ""}）`);
      } else {
        lines = c.filaments(machine).filter((x) => hit(x.name)).map((x) => `- ${x.name}（${x.type}${x.vendor ? `，${x.vendor}` : ""}${x.id ? `，SKU ${x.id}` : ""}）`);
      }
      if (!lines.length) return `没有匹配的 ${category} 配置${machine ? `（机型 ${machine}）` : ""}${query ? `（"${query}"）` : ""}。`;
      const shown = lines.slice(0, 200);
      return [`${lines.length} 个 ${category} 配置${machine ? `（兼容 ${machine}）` : ""}：`, ...shown, ...(lines.length > shown.length ? [`…还有 ${lines.length - shown.length} 个，请用 query 缩小范围`] : [])].join("\n");
    }),
  );

  server.registerTool(
    "slicer_setting_docs",
    {
      title: "Slicer setting docs",
      description: "Look up documentation for slice_model override keys: exact key names, value formats, valid enum values (config names vs GUI labels!) and known pitfalls like the 100% infill pattern restriction. ALWAYS consult this before composing overrides. Call without a query for the recommended workflow plus a grouped index of all documented keys; query by key name, GUI label, or topic (e.g. 'infill', 'rectilinear', 'support', 'temperature', 'vase').",
      inputSchema: { query: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    run(({ query }: { query?: string }) => formatSettingDocs(searchSettingDocs(query), !!query?.trim())),
  );

  server.registerTool(
    "slice_model",
    {
      title: "Slice a model",
      description:
        "Slice a library model (modelId from request_upload / list_models) into a printable 3MF with the server's BambuStudio CLI. " +
        "Mesh files (STL/OBJ/…) need machine + process (browse with list_slicer_profiles) or a settings template (a previous slice or a sliced 3MF in the library). " +
        "A 3MF saved from Bambu Studio slices with its own embedded settings. " +
        "Use preset_id for a scenario preset; PETG scenario presets automatically apply surface-quality tuning before your explicit overrides. Raw process/template requests keep their own settings. " +
        "Filament colours come from the filament profile (e.g. Bambu PLA Basic = green #00AE42); to print from a loaded tray of another colour set overrides.filament_colour to that tray's colour from get_status (e.g. \"#FFFFFF\"), otherwise plan_print cannot match it. " +
        "IMPORTANT: call slicer_setting_docs before composing overrides — enum values are config names that often differ from GUI labels; overrides are validated and known-invalid combos auto-corrected (see notes in the result). " +
        `Jobs run one at a time on the server (shared with the web console). Waits up to wait_seconds (default ${DEFAULT_WAIT}) and otherwise returns the slice id to poll with get_slice_job. ` +
        "Then: inspect_model slice_id=…, plan_print, start_print.",
      inputSchema: {
        model_id: z.string(),
        preset_id: z.enum(["draft", "standard", "visual", "strength", "miniature"]).optional().describe("Scenario preset with material-aware defaults (including PETG surface tuning)"),
        machine: z.string().optional().describe("Machine profile, e.g. 'Bambu Lab P1S 0.4 nozzle'"),
        process: z.string().optional().describe("Process profile, e.g. '0.20mm Standard @BBL X1C'"),
        filaments: z.array(z.string()).optional().describe("Filament profiles, one per project filament slot, e.g. ['Bambu PLA Basic @BBL X1C']"),
        settings_template_slice_id: z.string().optional().describe("Reuse the project settings of a finished slice"),
        settings_template_model_id: z.string().optional().describe("Reuse the project settings of a sliced 3MF in the library"),
        overrides: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('e.g. {"layer_height": 0.28, "sparse_infill_density": "20%", "enable_support": "1"}'),
        plate: z.number().int().min(0).optional().describe("Plate to slice (1-based); default 0 = all plates"),
        arrange: z.boolean().optional().describe("Auto-arrange; default true for meshes, false for 3MF"),
        orient: z.boolean().optional().describe("Auto-orient; default true for meshes, false for 3MF"),
        scale: z.number().positive().optional().describe("Uniform scale factor (on top of the model's import unit)"),
        rotate: z.number().optional().describe("Z rotation in degrees"),
        repetitions: z.number().int().min(1).max(64).optional().describe("Print N copies"),
        bed_type: z.string().optional().describe(`Plate for slicing: ${BED_TYPES.map((b) => `'${b.cli}'`).join(", ")}`),
        printer: printerArg.describe("Printer this slice is intended for (remembered for plan_print/start_print)"),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT).default(DEFAULT_WAIT),
      },
    },
    run(async (a: {
      model_id: string; preset_id?: string; machine?: string; process?: string; filaments?: string[]; settings_template_slice_id?: string; settings_template_model_id?: string;
      overrides?: Record<string, string | number | boolean>; plate?: number; arrange?: boolean; orient?: boolean; scale?: number; rotate?: number; repetitions?: number;
      bed_type?: string; printer?: string; wait_seconds: number;
    }) => {
      const printerId = (a.printer || app.printers.all().length === 1) ? resolvePrinter(app.printers, a.printer).config.id : undefined;
      const row = enqueueSlice(app, {
        modelId: a.model_id,
        presetId: a.preset_id,
        printerId,
        machine: a.machine,
        process: a.process,
        filaments: a.filaments,
        templateSliceId: a.settings_template_slice_id,
        templateModelId: a.settings_template_model_id,
        overrides: a.overrides,
        plate: a.plate,
        arrange: a.arrange,
        orient: a.orient,
        scale: a.scale,
        rotate: a.rotate,
        repetitions: a.repetitions,
        bedType: a.bed_type,
      }, "mcp");
      const s = await waitSlice(app, row.id, a.wait_seconds * 1000);
      const body = describe(s.id);
      if (s.status === "done") return `${body}\n\n下一步：plan_print slice_id=${s.id}（预览料盘映射）→ start_print。`;
      if (s.status === "failed") return { isError: true, content: [{ type: "text" as const, text: body }] };
      return `${body}\n\n仍在进行中：稍后调用 get_slice_job slice_id=${s.id}（可带 wait_seconds 继续等待）。`;
    }),
  );

  server.registerTool(
    "get_slice_job",
    {
      title: "Slice job status",
      description: "Status of a slice (queued / running / done / failed) with results or the error. Optionally wait for it to finish. Without slice_id, lists the most recent slices (web and MCP).",
      inputSchema: { slice_id: z.string().optional(), wait_seconds: z.number().int().min(0).max(MAX_WAIT).default(0) },
      annotations: { readOnlyHint: true },
    },
    run(async ({ slice_id, wait_seconds }: { slice_id?: string; wait_seconds: number }) => {
      if (!slice_id) {
        const rows = app.db.listSlices(undefined, 10);
        return rows.length ? rows.map((s) => `${s.id} — ${s.status} · 模型 ${s.model_id} · ${s.source ?? "web"} · ${s.created_at.slice(0, 16).replace("T", " ")}`).join("\n") : "还没有切片记录。";
      }
      const s = await waitSlice(app, slice_id, wait_seconds * 1000);
      return describe(s.id);
    }),
  );
}
