import { Client } from "basic-ftp";
import type { FileInfo } from "./types.js";
import { Writable } from "node:stream";

/**
 * FTPS (implicit TLS on :990) access to the printer's SD card. Bambu firmware
 * tolerates only a couple of concurrent control connections, so every call is
 * serialized through a per-printer queue.
 */
export class PrinterFtp {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private host: string, private accessCode: string) {}

  private run<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const task = this.queue.then(
      () => this.withClient(fn),
      () => this.withClient(fn),
    );
    this.queue = task.catch(() => {});
    return task;
  }

  private async withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client(30000);
    client.ftp.verbose = false;
    try {
      await client.access({
        host: this.host,
        port: 990,
        user: "bblp",
        password: this.accessCode,
        secure: "implicit",
        secureOptions: { rejectUnauthorized: false },
      });
      return await fn(client);
    } finally {
      client.close();
    }
  }

  list(remotePath = "/"): Promise<FileInfo[]> {
    return this.run(async (c) => {
      const list = await c.list(remotePath);
      return list
        .filter((f) => f.name !== "." && f.name !== "..")
        .map((f) => ({
          name: f.name,
          size: f.size,
          date: f.modifiedAt?.toISOString() ?? parseListDate(f.rawModifiedAt) ?? "",
          type: f.isDirectory ? ("directory" as const) : ("file" as const),
        }));
    });
  }

  upload(localPath: string, remotePath: string, onProgress?: (bytes: number) => void): Promise<void> {
    return this.run(async (c) => {
      if (onProgress) c.trackProgress((info) => onProgress(info.bytesOverall));
      try {
        const dir = remotePath.substring(0, remotePath.lastIndexOf("/"));
        if (dir && dir !== "/") await c.ensureDir(dir).catch(() => {});
        await c.uploadFrom(localPath, remotePath);
      } finally {
        c.trackProgress();
      }
    });
  }

  download(remotePath: string, localPath: string, onProgress?: (bytes: number) => void): Promise<void> {
    return this.run(async (c) => {
      if (onProgress) c.trackProgress((info) => onProgress(info.bytesOverall));
      try {
        await c.downloadTo(localPath, remotePath);
      } finally {
        c.trackProgress();
      }
    });
  }

  downloadToStream(remotePath: string, writable: Writable, startAt = 0): Promise<void> {
    return this.run(async (c) => {
      await c.downloadTo(writable, remotePath, startAt);
    });
  }

  remove(remotePath: string): Promise<void> {
    return this.run(async (c) => {
      await c.remove(remotePath);
    });
  }

  size(remotePath: string): Promise<number> {
    return this.run((c) => c.size(remotePath));
  }
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Bambu's FTP server has no MLSD/MDTM-in-LIST, so dates arrive Unix-style:
 * "May 21 22:33" (within ~6 months, year implied) or "Nov 09 2025".
 * Timestamps are the printer's local clock, returned here as a naive ISO
 * string (no zone) so the UI can show them verbatim.
 */
export function parseListDate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(?:(\d{4})|(\d{1,2}):(\d{2}))$/);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return undefined;
  const day = Number(m[2]);
  const now = new Date();
  let year = m[3] ? Number(m[3]) : now.getFullYear();
  const hh = m[4] ? Number(m[4]) : 0;
  const mm = m[5] ? Number(m[5]) : 0;
  if (!m[3]) {
    // Implied-year form: if the date would land in the future, it was last year.
    const candidate = new Date(year, month, day, hh, mm);
    if (candidate.getTime() - now.getTime() > 2 * 24 * 3600 * 1000) year -= 1;
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}-${pad(month + 1)}-${pad(day)}T${pad(hh)}:${pad(mm)}:00`;
}
