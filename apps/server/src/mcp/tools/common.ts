import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AppContext } from "../../services/context.js";
import type { Principal } from "../../auth/auth.js";

/** Per-request context handed to every MCP tool. */
export interface McpCtx {
  app: AppContext;
  principal: Principal;
  /** External base URL for links/curl commands, e.g. "http://example.com:8686" */
  baseUrl: string;
}

export const printerArg = z
  .string()
  .optional()
  .describe("Printer ID or name (case-insensitive). Omit when only one printer is configured; with several, you must name one.");

export const text = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }] });

/** Service errors become readable tool errors instead of protocol failures. */
export function run<A>(fn: (args: A) => Promise<CallToolResult | string> | CallToolResult | string) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      const r = await fn(args);
      return typeof r === "string" ? text(r) : r;
    } catch (err) {
      const e = err as { message?: string; status?: number; details?: unknown };
      const extra = e.details ? `\n${JSON.stringify(e.details).slice(0, 800)}` : "";
      return { isError: true, content: [{ type: "text", text: `${e.message ?? String(err)}${extra}` }] };
    }
  };
}

export function commandResult(action: string, res: { result?: string; reason?: string } | undefined): string {
  if (res?.result && res.result !== "success") return `${action}：打印机返回 ${res.result}${res.reason ? `（${res.reason}）` : ""}`;
  return `${action}：已发送`;
}
