import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { sha256 } from "../auth/auth.js";
import type { TransferRow } from "../db.js";
import { httpError, type AppContext } from "./context.js";
import { checkModelName } from "./models.js";
import { checkSdPath } from "./files.js";

/**
 * One-time links that let an AI client move files with curl instead of
 * pushing bytes through tool arguments. The token in the URL is the only
 * credential, so links are short-lived; uploads are single-use.
 */
export const TRANSFER_TTL_MS = 10 * 60 * 1000;

export type DownloadTarget =
  | { type: "file"; path: string; name: string }
  | { type: "sd"; printerId: string; path: string };
export interface UploadTarget {
  filename: string;
  maxBytes: number;
}

function create(ctx: AppContext, kind: "upload" | "download", target: UploadTarget | DownloadTarget) {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  const row: TransferRow = {
    token_hash: sha256(token),
    kind,
    target: JSON.stringify(target),
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + TRANSFER_TTL_MS).toISOString(),
    used_at: null,
  };
  ctx.db.purgeExpired(row.created_at);
  ctx.db.insertTransfer(row);
  return { token, expiresAt: row.expires_at };
}

export function createUpload(ctx: AppContext, filename: string) {
  checkModelName(filename);
  return create(ctx, "upload", { filename: path.basename(filename), maxBytes: ctx.cfg.uploadMaxBytes });
}

export function createDownload(ctx: AppContext, target: DownloadTarget) {
  if (target.type === "file" && !fs.existsSync(target.path)) throw httpError(404, "文件不存在");
  if (target.type === "sd") checkSdPath(target.path);
  return create(ctx, "download", target);
}

/** Look up a live transfer; uploads are claimed (burned) atomically here. */
export function openTransfer(ctx: AppContext, token: string, kind: "upload" | "download"): UploadTarget | DownloadTarget {
  const hash = sha256(token);
  const row = ctx.db.getTransfer(hash);
  if (!row || row.kind !== kind) throw httpError(404, "链接无效");
  if (Date.parse(row.expires_at) < Date.now()) throw httpError(410, "链接已过期，请重新获取");
  if (kind === "upload" && !ctx.db.claimTransfer(hash, new Date().toISOString())) throw httpError(410, "上传链接只能使用一次，请重新调用 request_upload");
  return JSON.parse(row.target);
}
