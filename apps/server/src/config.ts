import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PrinterConfig } from "@bambu-web/core";

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  uploadsDir: string;
  slicesDir: string;
  cacheDir: string;
  printers: PrinterConfig[];
  mock: boolean;
  slicerCli?: string;
  discovery: { enabled: boolean; intervalMs: number; interfaces: string[] };
  auth: AuthConfig;
  /** External base URL used in curl commands handed to MCP clients (falls back to the request Host) */
  publicUrl?: string;
  uploadMaxBytes: number;
}

export interface AuthConfig {
  /** BAMBU_AUTH=0 turns every check off (LAN debugging only) */
  enabled: boolean;
  /** BAMBU_ADMIN_PASSWORD: hashed into the DB on first start */
  adminPassword?: string;
  /** read X-Forwarded-For / X-Forwarded-Proto from a reverse proxy */
  trustProxy: boolean;
  /** "auto" = Secure cookie only when the request arrived over HTTPS */
  cookieSecure: "auto" | "always" | "never";
  /** extra origins allowed for CORS (same-origin always works) */
  allowedOrigins: string[];
}

const DEFAULT_PORT = 8686;

export function loadConfig(): ServerConfig {
  const dataDir = process.env.BAMBU_WEB_DATA_DIR ?? path.resolve(process.cwd(), "data");
  const uploadsDir = path.join(dataDir, "uploads");
  const slicesDir = path.join(dataDir, "slices");
  const cacheDir = path.join(dataDir, "cache");
  for (const d of [dataDir, uploadsDir, slicesDir, cacheDir]) fs.mkdirSync(d, { recursive: true });

  const printersFile = path.join(dataDir, "printers.json");
  let printers: PrinterConfig[] = [];
  if (fs.existsSync(printersFile)) {
    printers = JSON.parse(fs.readFileSync(printersFile, "utf8")).printers ?? [];
  } else {
    // Bootstrap from the bambu-mcp config if present (same schema).
    const legacy = path.join(os.homedir(), ".bambu-mcp", "printers.json");
    if (fs.existsSync(legacy)) {
      printers = JSON.parse(fs.readFileSync(legacy, "utf8")).printers ?? [];
      fs.writeFileSync(printersFile, JSON.stringify({ printers }, null, 2));
    }
  }
  return {
    port: Number(process.env.PORT ?? DEFAULT_PORT),
    host: process.env.HOST ?? "0.0.0.0",
    dataDir,
    uploadsDir,
    slicesDir,
    cacheDir,
    printers,
    mock: process.env.MOCK === "1",
    slicerCli: process.env.BAMBU_STUDIO_CLI,
    discovery: {
      enabled: process.env.BAMBU_DISCOVERY !== "0" && process.env.MOCK !== "1",
      intervalMs: Math.max(10_000, Number(process.env.BAMBU_DISCOVERY_INTERVAL_MS) || 60_000),
      interfaces: (process.env.BAMBU_DISCOVERY_INTERFACES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    },
    auth: {
      enabled: process.env.BAMBU_AUTH !== "0",
      adminPassword: process.env.BAMBU_ADMIN_PASSWORD || undefined,
      trustProxy: process.env.BAMBU_TRUST_PROXY === "1",
      cookieSecure: process.env.BAMBU_COOKIE_SECURE === "1" ? "always" : process.env.BAMBU_COOKIE_SECURE === "0" ? "never" : "auto",
      allowedOrigins: (process.env.BAMBU_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    },
    publicUrl: process.env.BAMBU_PUBLIC_URL?.replace(/\/+$/, "") || undefined,
    uploadMaxBytes: Math.max(1, Number(process.env.BAMBU_UPLOAD_MAX_MB) || 200) * 1024 * 1024,
  };
}

export function savePrinters(cfg: ServerConfig, printers: PrinterConfig[]) {
  const target = path.join(cfg.dataDir, "printers.json");
  fs.writeFileSync(`${target}.tmp`, JSON.stringify({ printers }, null, 2), { mode: 0o600 });
  fs.renameSync(`${target}.tmp`, target);
  cfg.printers = printers;
}
