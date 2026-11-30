import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { PrinterHandle } from "./printer-manager.js";

/**
 * Local cache for SD-card media. P1 timelapses are MJPEG AVIs that no
 * browser plays, and FTPS from the printer runs at ~0.2 MB/s, so: download
 * once (with progress), transcode AVI -> H.264 MP4 with ffmpeg, keep both.
 */
export type MediaState = "idle" | "downloading" | "transcoding" | "ready" | "failed";
export interface MediaJob {
  key: string;
  printerId: string;
  remote: string;
  state: MediaState;
  progress: number; // 0..1
  bytes: number;
  total?: number;
  error?: string;
  url?: string;
}

export class MediaCache extends EventEmitter {
  private jobs = new Map<string, MediaJob>();
  constructor(private cacheDir: string) {
    super();
  }

  key(printerId: string, remote: string) {
    return createHash("sha1").update(`${printerId}:${remote}`).digest("hex").slice(0, 16);
  }
  private rawPath(job: MediaJob) {
    return path.join(this.cacheDir, job.printerId, `${job.key}_${path.basename(job.remote)}`);
  }
  private playablePath(job: MediaJob) {
    const raw = this.rawPath(job);
    return /\.avi$/i.test(raw) ? raw.replace(/\.avi$/i, ".mp4") : raw;
  }

  /** Current state; kicks off download+transcode when not cached. */
  ensure(h: PrinterHandle, remote: string, expectedSize?: number): MediaJob {
    const key = this.key(h.config.id, remote);
    let job = this.jobs.get(key);
    if (!job) {
      job = { key, printerId: h.config.id, remote, state: "idle", progress: 0, bytes: 0, total: expectedSize };
      this.jobs.set(key, job);
    }
    const playable = this.playablePath(job);
    if (fs.existsSync(playable)) {
      job.state = "ready";
      job.progress = 1;
      job.url = `/api/media/${key}`;
      return job;
    }
    if (job.state === "idle" || job.state === "failed") void this.run(h, job);
    return job;
  }

  get(key: string): { job: MediaJob; file: string } | undefined {
    const job = this.jobs.get(key);
    if (!job) return undefined;
    const file = this.playablePath(job);
    return fs.existsSync(file) ? { job, file } : undefined;
  }

  private update(job: MediaJob, patch: Partial<MediaJob>) {
    Object.assign(job, patch);
    this.emit("media", { ...job });
  }

  private async run(h: PrinterHandle, job: MediaJob) {
    const raw = this.rawPath(job);
    fs.mkdirSync(path.dirname(raw), { recursive: true });
    try {
      if (!fs.existsSync(raw)) {
        this.update(job, { state: "downloading", progress: 0, bytes: 0, error: undefined });
        if (!job.total) job.total = await h.ftp.size(job.remote).catch(() => undefined);
        const tmp = `${raw}.part`;
        let last = 0;
        await h.ftp.download(job.remote, tmp, (bytes) => {
          if (Date.now() - last > 500) {
            last = Date.now();
            this.update(job, { bytes, progress: job.total ? Math.min(0.99, bytes / job.total) : 0 });
          }
        });
        fs.renameSync(tmp, raw);
      }
      const playable = this.playablePath(job);
      if (playable !== raw && !fs.existsSync(playable)) {
        this.update(job, { state: "transcoding", progress: 0 });
        await transcode(raw, playable, (p) => this.update(job, { progress: p }));
      }
      this.update(job, { state: "ready", progress: 1, url: `/api/media/${job.key}` });
    } catch (err) {
      this.update(job, { state: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  }
}

function transcode(input: string, output: string, onProgress: (p: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const tmp = `${output}.part.mp4`;
    // MJPEG frames -> H.264 (yuv420p for Safari), faststart for progressive playback.
    const args = ["-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-i", input, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", tmp];
    const ff = spawn("ffmpeg", args);
    let frames = 0;
    let total: number | undefined;
    // estimate total frames from ffprobe (best effort)
    const probe = spawn("ffprobe", ["-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", input]);
    let probeOut = "";
    probe.stdout.on("data", (d) => (probeOut += d));
    probe.on("close", () => {
      const n = parseInt(probeOut.trim(), 10);
      if (Number.isFinite(n) && n > 0) total = n;
    });
    ff.stdout.on("data", (d: Buffer) => {
      const m = d.toString().match(/frame=(\d+)/);
      if (m) {
        frames = parseInt(m[1], 10);
        if (total) onProgress(Math.min(0.99, frames / total));
      }
    });
    let stderr = "";
    ff.stderr.on("data", (d) => (stderr += d));
    ff.on("error", reject);
    ff.on("close", (code) => {
      if (code === 0) {
        fs.renameSync(tmp, output);
        resolve();
      } else {
        fs.rmSync(tmp, { force: true });
        reject(new Error(`ffmpeg 转码失败 (exit ${code}): ${stderr.trim().split("\n").pop() ?? ""}`));
      }
    });
  });
}
