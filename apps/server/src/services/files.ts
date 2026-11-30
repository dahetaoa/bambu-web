import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { PrinterHandle } from "../printer-manager.js";
import { httpError, type AppContext } from "./context.js";

/** SD-card paths come from clients: absolute, no traversal. */
export function checkSdPath(p: string | undefined): string {
  if (!p || !p.startsWith("/") || p.includes("..")) throw httpError(400, "非法路径");
  return p;
}

export async function listSd(h: PrinterHandle, dir = "/") {
  checkSdPath(dir);
  const list = await h.ftp.list(dir);
  return list.sort((a, b) => (a.type === b.type ? b.date.localeCompare(a.date) : a.type === "directory" ? -1 : 1));
}

function cachePath(ctx: AppContext, printerId: string, remote: string) {
  const hash = createHash("sha1").update(remote).digest("hex").slice(0, 12);
  return path.join(ctx.cfg.cacheDir, printerId, `${hash}_${path.basename(remote)}`);
}

/** Download an SD-card file into the local cache (once) and return the local path. */
export async function fetchSdFile(ctx: AppContext, h: PrinterHandle, remote: string): Promise<string> {
  checkSdPath(remote);
  const local = cachePath(ctx, h.config.id, remote);
  if (!fs.existsSync(local)) {
    fs.mkdirSync(path.dirname(local), { recursive: true });
    const tmp = `${local}.part`;
    try {
      await h.ftp.download(remote, tmp);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      // basic-ftp reports a missing file as FTP 550; the MOCK SD card as ENOENT
      const code = (err as { code?: number | string }).code;
      if (code === 550 || code === "ENOENT") throw httpError(404, `SD 卡上没有 ${remote}`);
      throw err;
    }
    fs.renameSync(tmp, local);
  }
  return local;
}

export async function deleteSd(ctx: AppContext, h: PrinterHandle, remote: string) {
  checkSdPath(remote);
  await h.ftp.remove(remote);
  const local = cachePath(ctx, h.config.id, remote);
  if (fs.existsSync(local)) fs.unlinkSync(local);
}
