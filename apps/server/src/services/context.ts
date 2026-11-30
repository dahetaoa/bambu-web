import type { ProfileCatalog } from "@bambu-web/core";
import type { ServerConfig } from "../config.js";
import type { Db } from "../db.js";
import type { PrinterManager } from "../printer-manager.js";
import type { SliceJobs } from "../slice-jobs.js";
import type { MediaCache } from "../media.js";

/** Everything a service needs; shared by the REST routes and the MCP tools. */
export interface AppContext {
  cfg: ServerConfig;
  db: Db;
  printers: PrinterManager;
  jobs: SliceJobs;
  media: MediaCache;
  catalog: ProfileCatalog | null;
}

/** Who asked: recorded on slices/prints so history can tell AI-initiated work apart. */
export type Source = "web" | "mcp";

export function httpError(status: number, message: string, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { status, ...extra });
}
