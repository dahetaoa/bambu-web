import * as tls from "node:tls";
import { EventEmitter } from "node:events";

/**
 * P1/A1 series camera: TLS socket on :6000, one 80-byte auth packet, then
 * an endless sequence of [16-byte header][JPEG] frames (~2 fps, 1280x720).
 * The printer tolerates very few concurrent viewers, so this class holds a
 * single upstream connection while at least one subscriber is attached and
 * fans frames out in-process (the server turns them into MJPEG / WS).
 */

export interface CameraOptions {
  host: string;
  accessCode: string;
  port?: number;
  /** Keep the upstream open this long after the last subscriber leaves (default 60 s). */
  lingerMs?: number;
}

export type CameraState = "idle" | "connecting" | "streaming" | "error";

export declare interface P1Camera {
  on(event: "frame", listener: (jpeg: Buffer, ts: number) => void): this;
  on(event: "state", listener: (state: CameraState, error?: string) => void): this;
  emit(event: "frame", jpeg: Buffer, ts: number): boolean;
  emit(event: "state", state: CameraState, error?: string): boolean;
}

export class P1Camera extends EventEmitter {
  private opts: Required<CameraOptions>;
  private socket: tls.TLSSocket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private subscribers = 0;
  private lingerTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryMs = 2000;
  private _state: CameraState = "idle";
  private _lastFrame: Buffer | null = null;
  private _lastFrameAt = 0;
  private frameTimes: number[] = [];
  lastError?: string;

  constructor(opts: CameraOptions) {
    super();
    this.setMaxListeners(200);
    this.opts = { port: 6000, lingerMs: 60_000, ...opts };
  }

  get state() {
    return this._state;
  }
  get lastFrame() {
    return this._lastFrame;
  }
  get lastFrameAt() {
    return this._lastFrameAt;
  }
  get subscriberCount() {
    return this.subscribers;
  }
  /** Frames per second over the last ~10 frames. */
  get fps(): number {
    if (this.frameTimes.length < 2) return 0;
    const span = this.frameTimes[this.frameTimes.length - 1] - this.frameTimes[0];
    return span > 0 ? ((this.frameTimes.length - 1) * 1000) / span : 0;
  }

  /** Attach a viewer. Returns a detach function. */
  subscribe(onFrame: (jpeg: Buffer, ts: number) => void): () => void {
    this.subscribers++;
    this.on("frame", onFrame);
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = null;
    }
    this.ensureConnected();
    // Replay the most recent frame right away so a viewer that comes back
    // (page switch, reload) sees a picture instantly instead of waiting for
    // the next ~0.5 fps frame. The upstream is kept alive for `lingerMs`
    // after the last viewer leaves, so this frame is normally fresh.
    if (this._lastFrame && Date.now() - this._lastFrameAt < 60_000) {
      queueMicrotask(() => onFrame(this._lastFrame!, this._lastFrameAt));
    }
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.off("frame", onFrame);
      this.subscribers = Math.max(0, this.subscribers - 1);
      if (this.subscribers === 0) {
        this.lingerTimer = setTimeout(() => this.disconnect(), this.opts.lingerMs);
        this.lingerTimer.unref?.();
      }
    };
  }

  /** Grab one frame (from cache if fresh, otherwise connect and wait). */
  snapshot(timeoutMs = 8000): Promise<Buffer> {
    if (this._lastFrame && Date.now() - this._lastFrameAt < 3000) return Promise.resolve(this._lastFrame);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        detach();
        reject(new Error(this.lastError ? `摄像头无画面：${this.lastError}` : "摄像头超时未返回画面"));
      }, timeoutMs);
      const detach = this.subscribe((jpeg) => {
        clearTimeout(timer);
        detach();
        resolve(jpeg);
      });
    });
  }

  private setState(s: CameraState, err?: string) {
    this._state = s;
    if (err) this.lastError = err;
    this.emit("state", s, err);
  }

  private ensureConnected() {
    if (this.socket || this._state === "connecting") return;
    this.connect();
  }

  private connect() {
    this.setState("connecting");
    this.buffer = Buffer.alloc(0);
    const socket = tls.connect({
      host: this.opts.host,
      port: this.opts.port,
      rejectUnauthorized: false,
      servername: undefined,
    });
    this.socket = socket;
    socket.setTimeout(20000);
    socket.once("secureConnect", () => {
      const auth = Buffer.alloc(80);
      auth.writeUInt32LE(0x40, 0);
      auth.writeUInt32LE(0x3000, 4);
      auth.writeUInt32LE(0, 8);
      auth.writeUInt32LE(0, 12);
      auth.write("bblp", 16, "ascii");
      auth.write(this.opts.accessCode, 48, "ascii");
      socket.write(auth);
    });
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("timeout", () => {
      this.lastError = "摄像头连接空闲超时";
      socket.destroy();
    });
    socket.on("error", (err) => {
      this.lastError = err.message;
    });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
      if (this.subscribers > 0) {
        this.setState("error", this.lastError ?? "连接已关闭");
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.subscribers > 0) this.connect();
        }, this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 15000);
      } else {
        this.setState("idle");
      }
    });
  }

  private onData(chunk: Buffer) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    // Frame loop: header(16) + payload
    while (this.buffer.length >= 16) {
      const size = this.buffer.readUInt32LE(0);
      if (size === 0 || size > 8 * 1024 * 1024) {
        // Lost sync; try to resync on the next JPEG SOI marker.
        const idx = this.buffer.indexOf(Buffer.from([0xff, 0xd8, 0xff]), 1);
        if (idx < 16) {
          this.buffer = Buffer.alloc(0);
          return;
        }
        this.buffer = this.buffer.subarray(idx - 16);
        continue;
      }
      if (this.buffer.length < 16 + size) return;
      const jpeg = Buffer.from(this.buffer.subarray(16, 16 + size));
      this.buffer = this.buffer.subarray(16 + size);
      if (jpeg[0] === 0xff && jpeg[1] === 0xd8) {
        const now = Date.now();
        this._lastFrame = jpeg;
        this._lastFrameAt = now;
        this.frameTimes.push(now);
        if (this.frameTimes.length > 10) this.frameTimes.shift();
        this.retryMs = 2000;
        if (this._state !== "streaming") this.setState("streaming");
        this.emit("frame", jpeg, now);
      }
    }
  }

  disconnect() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    const s = this.socket;
    this.socket = null;
    if (s) {
      try {
        s.destroy();
      } catch {}
    }
    this.setState("idle");
  }
}
