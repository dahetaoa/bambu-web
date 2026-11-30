import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolvePrinter } from "../../services/printers.js";
import { listSd, deleteSd } from "../../services/files.js";
import { printerArg, run, type McpCtx } from "./common.js";

export function registerSdTools(server: McpServer, m: McpCtx) {
  const { printers } = m.app;

  server.registerTool(
    "list_sd_files",
    {
      title: "List SD card",
      description: "List files on a printer's SD card (print cache /cache, timelapse videos /timelapse, etc.). To print one of them use print_sd_file; to fetch one use get_download kind=sd.",
      inputSchema: { printer: printerArg, path: z.string().default("/").describe("Absolute directory, e.g. '/', '/cache', '/timelapse'") },
      annotations: { readOnlyHint: true },
    },
    run(async ({ printer, path }: { printer?: string; path: string }) => {
      const files = await listSd(resolvePrinter(printers, printer), path);
      if (!files.length) return `${path}：空`;
      return [`${path}（${files.length} 项）`, ...files.map((f) => (f.type === "directory" ? `${f.name}/` : `${f.name}  ${(f.size / 1024 / 1024).toFixed(2)} MB  ${f.date}`))].join("\n");
    }),
  );

  server.registerTool(
    "delete_sd_file",
    {
      title: "Delete SD file",
      description: "Delete a file from a printer's SD card.",
      inputSchema: { printer: printerArg, path: z.string().describe("Absolute file path on the SD card") },
      annotations: { destructiveHint: true },
    },
    run(async ({ printer, path }: { printer?: string; path: string }) => {
      await deleteSd(m.app, resolvePrinter(printers, printer), path);
      return `已删除 ${path}`;
    }),
  );
}
