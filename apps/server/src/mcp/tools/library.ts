import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { analyze3mf, type ThreeMfInfo } from "@bambu-web/core";
import { requireModel } from "../../services/models.js";
import { requireSlice } from "../../services/slicing.js";
import { resolvePrinter } from "../../services/printers.js";
import { createUpload, createDownload, TRANSFER_TTL_MS } from "../../services/transfer.js";
import { httpError } from "../../services/context.js";
import { MODEL_EXTS } from "../../services/models.js";
import { formatDuration } from "../../util.js";
import { formatModel, formatPrint } from "../format.js";
import { printerArg, run, type McpCtx } from "./common.js";

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function formatInfo(source: string, info: ThreeMfInfo): string {
  const lines = [`## ${source}`, info.sliced ? "已切片，可直接打印（start_print / print_sd_file）" : "未切片：先用 slice_model 切片"];
  lines.push(`项目耗材槽：${info.projectFilamentCount}${info.projectFilamentColors?.length ? ` — ${info.projectFilamentColors.map((c, i) => `${i + 1}: ${info.projectFilamentTypes?.[i] ?? ""} ${c}`).join(" | ")}` : ""}`);
  if (info.printerSettingsId) lines.push(`机器配置：${info.printerSettingsId}`);
  for (const p of info.plates) {
    lines.push("", `### 板 ${p.index}${p.hasGcode ? "" : "（未切片）"}`);
    if (p.hasGcode) lines.push(`- G-code ${((p.gcodeSizeBytes ?? 0) / 1024).toFixed(0)} KB，MD5 ${p.gcodeMd5} · 预计 ${p.predictionSeconds ? formatDuration(p.predictionSeconds) : "?"} · ${p.weightGrams ?? "?"} g`);
    if (p.bedType) lines.push(`- 打印板：${p.bedType}`);
    if (p.printerModelId) lines.push(`- 切片机型：${p.printerModelId}${p.nozzleDiameters ? ` · 喷嘴 ${p.nozzleDiameters}` : ""}`);
    if (p.filaments.length) {
      lines.push(`- 耗材：${p.filaments.map((f) => `#${f.id} ${f.type}${f.trayInfoIdx ? ` [${f.trayInfoIdx}]` : ""} ${f.color}${f.usedG !== undefined ? ` ${f.usedG}g` : ""}`).join("; ")}`);
    } else if (p.filamentColors.length) {
      lines.push(`- 耗材颜色：${p.filamentColors.join(", ")}（槽位 ${p.usedFilamentPositions.join(", ")}）`);
    }
    if (p.objects.length) {
      const shown = p.objects.slice(0, 30);
      lines.push(`- 对象（${p.objects.length}，id 用于 skip_objects）：${shown.map((o) => `${o.name || "unnamed"} (id ${o.id}${o.skipped ? ", 已跳过" : ""})`).join(", ")}${p.objects.length > 30 ? ", …" : ""}`);
    }
  }
  return lines.join("\n");
}

export function registerLibraryTools(server: McpServer, m: McpCtx) {
  const { app } = m;
  const minutes = Math.round(TRANSFER_TTL_MS / 60000);

  server.registerTool(
    "request_upload",
    {
      title: "Upload a local model",
      description: `Get a one-time upload link for a local 3D model (${MODEL_EXTS.join(", ")}). Run the returned curl command in your shell; its JSON reply contains the modelId used by inspect_model / slice_model. The file bytes never pass through tool arguments. Identical files are de-duplicated. STEP/PLY must be converted to STL/OBJ first.`,
      inputSchema: {
        filename: z.string().describe("File name with extension, e.g. 'bracket.stl' (the local path goes into the curl command, not here)"),
        local_path: z.string().optional().describe("Optional local path, only used to pre-fill the curl command"),
      },
    },
    run(({ filename, local_path }: { filename: string; local_path?: string }) => {
      const { token } = createUpload(app, filename);
      const url = `${m.baseUrl}/api/transfer/${token}`;
      return [
        `上传链接已生成（${minutes} 分钟内有效，只能使用一次，上限 ${Math.round(app.cfg.uploadMaxBytes / 1024 / 1024)} MB）。在终端执行：`,
        "",
        `curl -fsS -F file=@${shellQuote(local_path ?? filename)} ${url}`,
        "",
        "返回的 JSON 中的 modelId 用于 inspect_model / slice_model；链接失效后重新调用 request_upload。",
      ].join("\n");
    }),
  );

  server.registerTool(
    "list_models",
    {
      title: "List models",
      description: "List models in the server's library (uploaded from the web console or via request_upload), newest first.",
      inputSchema: { query: z.string().optional().describe("Case-insensitive name filter"), limit: z.number().int().min(1).max(100).default(20) },
      annotations: { readOnlyHint: true },
    },
    run(({ query, limit }: { query?: string; limit: number }) => {
      const q = query?.toLowerCase();
      const models = app.db.listModels(200).filter((x) => !q || x.name.toLowerCase().includes(q)).slice(0, limit);
      return models.length ? models.map(formatModel).join("\n") : "模型库为空（或没有匹配项）。用 request_upload 上传本地文件。";
    }),
  );

  server.registerTool(
    "inspect_model",
    {
      title: "Inspect model / slice",
      description: "Report what is in a library model or a finished slice: for 3MF files the plates, embedded G-code + MD5, time/weight estimates, filament requirements (type/color/SKU) and object ids; for meshes the basic file info. Pass exactly one of model_id / slice_id.",
      inputSchema: { model_id: z.string().optional(), slice_id: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    run(({ model_id, slice_id }: { model_id?: string; slice_id?: string }) => {
      if (!!model_id === !!slice_id) throw httpError(400, "model_id 与 slice_id 二选一");
      if (slice_id) {
        const s = requireSlice(app, slice_id);
        if (s.status !== "done" || !s.output_path || !fs.existsSync(s.output_path)) throw httpError(409, `切片 ${slice_id} 状态为 ${s.status}，尚无结果`);
        return formatInfo(`切片 ${s.id}（模型 ${s.model_id}）`, analyze3mf(fs.readFileSync(s.output_path)));
      }
      const model = requireModel(app, model_id!);
      if (model.ext !== ".3mf") {
        const slices = app.db.listSlices(model.id, 5);
        return [formatModel(model), "网格模型：用 slice_model 切片（需要 machine + process，或 settings_template）。", ...(slices.length ? ["最近切片：", ...slices.map((s) => `- ${s.id} ${s.status} ${s.created_at.slice(0, 16)}`)] : [])].join("\n");
      }
      return formatInfo(`${model.name}（${model.id}）`, analyze3mf(fs.readFileSync(model.path)));
    }),
  );

  server.registerTool(
    "get_download",
    {
      title: "Download a file",
      description: `Get a curl command (link valid ${minutes} minutes) to download a finished slice (3MF), a library model, or a file from a printer's SD card (e.g. a timelapse video from list_sd_files).`,
      inputSchema: {
        kind: z.enum(["slice", "model", "sd"]),
        id: z.string().optional().describe("slice_id or model_id for kind=slice/model"),
        path: z.string().optional().describe("Absolute SD-card path for kind=sd"),
        printer: printerArg,
      },
      annotations: { readOnlyHint: true },
    },
    run(({ kind, id, path: sdPath, printer }: { kind: "slice" | "model" | "sd"; id?: string; path?: string; printer?: string }) => {
      let token: string;
      let name: string;
      if (kind === "sd") {
        if (!sdPath) throw httpError(400, "kind=sd 需要 path");
        const h = resolvePrinter(app.printers, printer);
        ({ token } = createDownload(app, { type: "sd", printerId: h.config.id, path: sdPath }));
        name = path.posix.basename(sdPath);
      } else {
        if (!id) throw httpError(400, `kind=${kind} 需要 id`);
        let file: string;
        if (kind === "slice") {
          const s = requireSlice(app, id);
          if (s.status !== "done" || !s.output_path) throw httpError(409, `切片 ${id} 状态为 ${s.status}，尚无结果`);
          file = s.output_path;
        } else file = requireModel(app, id).path;
        name = path.basename(file);
        ({ token } = createDownload(app, { type: "file", path: file, name }));
      }
      return [`下载链接（${minutes} 分钟内有效）。在终端执行：`, "", `curl -fsS -o ${shellQuote(name)} ${m.baseUrl}/api/transfer/${token}`].join("\n");
    }),
  );

  server.registerTool(
    "list_history",
    {
      title: "Print history",
      description: "Recent print jobs (started from the web console, MCP, or externally from Bambu Studio / the printer) with status and progress.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(10) },
      annotations: { readOnlyHint: true },
    },
    run(({ limit }: { limit: number }) => {
      const rows = app.db.listPrints(limit);
      return rows.length ? rows.map(formatPrint).join("\n") : "还没有打印记录。";
    }),
  );
}
