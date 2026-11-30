import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerPrinterTools } from "./tools/printers.js";
import { registerControlTools } from "./tools/control.js";
import { registerSdTools } from "./tools/sd.js";
import { registerLibraryTools } from "./tools/library.js";
import { registerSlicingTools } from "./tools/slicing.js";
import { registerPrintingTools } from "./tools/printing.js";
import type { McpCtx } from "./tools/common.js";

export const MCP_INSTRUCTIONS = `Bambu Lab printer farm server (bambu-web). The server owns the printer connections, the slicer (BambuStudio CLI) and the model library; everything the web console can do is available here with the same behaviour.

Typical flow for a local model file:
1. request_upload → run the returned curl command in your shell → note the modelId
2. inspect_model (plates, filaments, objects)
3. slicer_setting_docs before composing any overrides; list_slicer_profiles for profile names
4. slice_model → get_slice_job until done
5. plan_print (dry-run AMS filament→tray mapping) → start_print
6. get_status / get_camera_snapshot to monitor
Files never pass through tool arguments: use request_upload / get_download (curl) for file transfer.`;

export function buildMcpServer(m: McpCtx): McpServer {
  const server = new McpServer({ name: "bambu-web", version: "1.0.0" }, { instructions: MCP_INSTRUCTIONS });
  registerPrinterTools(server, m);
  registerControlTools(server, m);
  registerLibraryTools(server, m);
  registerSlicingTools(server, m);
  registerPrintingTools(server, m);
  registerSdTools(server, m);
  return server;
}
