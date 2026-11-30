import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolvePrinter } from "../../services/printers.js";
import { formatPrinterLine, formatStatus } from "../format.js";
import { printerArg, run, type McpCtx } from "./common.js";

export function registerPrinterTools(server: McpServer, m: McpCtx) {
  const { printers } = m.app;

  server.registerTool(
    "list_printers",
    {
      title: "List printers",
      description: "List the printers this server manages (discovered on the LAN) with their MQTT connection state. The server holds the printer connections itself — there is nothing to connect or add from the client side.",
      annotations: { readOnlyHint: true },
    },
    run(() => {
      const all = printers.all();
      return all.length ? all.map(formatPrinterLine).join("\n") : "尚未配置打印机。服务端通过局域网自动发现打印机，需要 printers.json 中至少有一个访问码。";
    }),
  );

  server.registerTool(
    "get_status",
    {
      title: "Printer status",
      description: "Current status of a printer: job, progress, remaining time, stage, temperatures, speed, light, HMS warnings and the AMS / external spool trays (with the tray numbers used by load_filament and ams_mapping).",
      inputSchema: { printer: printerArg },
      annotations: { readOnlyHint: true },
    },
    run(({ printer }: { printer?: string }) => formatStatus(resolvePrinter(printers, printer))),
  );

  server.registerTool(
    "get_version",
    {
      title: "Firmware versions",
      description: "Firmware and module version information reported by a printer.",
      inputSchema: { printer: printerArg },
      annotations: { readOnlyHint: true },
    },
    run(async ({ printer }: { printer?: string }) => {
      const h = resolvePrinter(printers, printer);
      const v = (await h.printer.getVersion()) as { module?: Array<{ name: string; sw_ver: string; hw_ver?: string }> };
      return v.module?.length ? v.module.map((mod) => `${mod.name}: ${mod.sw_ver}${mod.hw_ver ? ` (hw ${mod.hw_ver})` : ""}`).join("\n") : JSON.stringify(v);
    }),
  );

  server.registerTool(
    "reconnect_printer",
    {
      title: "Reconnect printer",
      description: "Drop and re-establish the server's MQTT session to a printer (after network changes or when get_status shows stale data).",
      inputSchema: { printer: printerArg },
    },
    run(async ({ printer }: { printer?: string }) => {
      const h = resolvePrinter(printers, printer);
      await h.printer.reconnectNow().catch(() => {});
      return formatPrinterLine(h);
    }),
  );

  server.registerTool(
    "get_camera_snapshot",
    {
      title: "Camera snapshot",
      description: "Take a JPEG snapshot from the printer's chamber camera and return it as an image, e.g. to check first-layer adhesion or spaghetti.",
      inputSchema: { printer: printerArg },
      annotations: { readOnlyHint: true },
    },
    run(async ({ printer }: { printer?: string }) => {
      const h = resolvePrinter(printers, printer);
      const jpeg = await h.camera.snapshot();
      return {
        content: [
          { type: "image" as const, data: Buffer.from(jpeg).toString("base64"), mimeType: "image/jpeg" },
          { type: "text" as const, text: `${h.config.name} 摄像头快照 · ${new Date().toLocaleString("zh-CN")}` },
        ],
      };
    }),
  );
}
