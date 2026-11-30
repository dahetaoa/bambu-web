import type { Context } from "hono";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

export function errorResponse(c: Context, err: unknown) {
  if (err instanceof ZodError) {
    return c.json({ error: `参数无效：${err.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("；")}`, details: err.issues }, 400);
  }
  const e = err as { status?: number; message?: string; code?: string; info?: unknown };
  const status = typeof e?.status === "number" ? e.status : e?.code === "NOT_CONNECTED" ? 503 : 500;
  if (status >= 500) console.error(err);
  return c.json({ error: e?.message ?? String(err), code: e?.code, info: e?.info }, status as 500);
}

export function safeName(name: string): string {
  return name.replace(/[^\w.\-一-鿿]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 120) || "model";
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
