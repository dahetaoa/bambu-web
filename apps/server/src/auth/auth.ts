import { randomBytes, scrypt as scryptCb, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import type { Db, SessionRow } from "../db.js";
import type { AuthConfig } from "../config.js";
import { httpError } from "../services/context.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number }) => Promise<Buffer>;

export const SESSION_COOKIE = "bw_session";
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
/** Sliding renewal granularity — avoids a DB write on every request. */
const TOUCH_EVERY_MS = 10 * 60 * 1000;
const KV_PASSWORD = "admin_password";

/** Header lookup that works for both Node IncomingMessage and fetch Request. */
export type HeaderGetter = (name: string) => string | undefined;

export type Principal =
  | { kind: "session"; tokenHash: string }
  | { kind: "bearer" } // `Authorization: Bearer <admin password>` (MCP clients, scripts)
  | { kind: "open" }; // BAMBU_AUTH=0

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const key = await scrypt(pw, salt, 64, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

function parseHash(stored: string) {
  const [algo, n, r, p, salt, key] = stored.split("$");
  return algo === "scrypt" ? { N: Number(n), r: Number(r), p: Number(p), salt: Buffer.from(salt, "base64"), key: Buffer.from(key, "base64") } : null;
}

async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const h = parseHash(stored);
  if (!h) return false;
  const actual = await scrypt(pw, h.salt, h.key.length, { N: h.N, r: h.r, p: h.p });
  return timingSafeEqual(actual, h.key);
}

function verifyPasswordSync(pw: string, stored: string): boolean {
  const h = parseHash(stored);
  if (!h) return false;
  return timingSafeEqual(scryptSync(pw, h.salt, h.key.length, { N: h.N, r: h.r, p: h.p }), h.key);
}

/**
 * Brute-force brake for a login exposed to the internet: per IP, 5 failures
 * within 5 minutes lock that IP for 15 minutes; more than 30 failures per
 * minute across all IPs pauses every login for a minute.
 */
class LoginLimiter {
  private perIp = new Map<string, { fails: number[]; lockedUntil: number }>();
  private global: number[] = [];

  check(ip: string, now = Date.now()) {
    const e = this.perIp.get(ip);
    if (e && e.lockedUntil > now) return Math.ceil((e.lockedUntil - now) / 1000);
    this.global = this.global.filter((t) => now - t < 60_000);
    if (this.global.length >= 30) return Math.ceil((this.global[0] + 60_000 - now) / 1000);
    return 0;
  }
  fail(ip: string, now = Date.now()) {
    const e = this.perIp.get(ip) ?? { fails: [], lockedUntil: 0 };
    e.fails = [...e.fails.filter((t) => now - t < 5 * 60_000), now];
    if (e.fails.length >= 5) {
      e.lockedUntil = now + 15 * 60_000;
      e.fails = [];
    }
    this.perIp.set(ip, e);
    this.global.push(now);
  }
  succeed(ip: string) {
    this.perIp.delete(ip);
  }
}

export class Auth {
  private limiter = new LoginLimiter();
  /** sha256 of the last Bearer password that verified, tied to the stored hash it verified against */
  private bearerOk: { digest: string; stored: string } | null = null;

  constructor(private db: Db, readonly cfg: AuthConfig) {}

  /** Hash BAMBU_ADMIN_PASSWORD into the DB on first start (or when a reset is requested). */
  async bootstrap(reset = process.env.BAMBU_ADMIN_PASSWORD_RESET === "1") {
    if (!this.cfg.enabled) {
      console.warn("⚠ auth: BAMBU_AUTH=0 — every API, the camera and /mcp are open to anyone who can reach this port");
      return;
    }
    if (this.cfg.adminPassword && (reset || !this.db.getKv(KV_PASSWORD))) {
      this.db.setKv(KV_PASSWORD, await hashPassword(this.cfg.adminPassword));
      if (reset) this.db.deleteSessionsExcept(null);
      console.log(`auth: admin password ${reset ? "reset" : "initialised"} from BAMBU_ADMIN_PASSWORD${reset ? " (all sessions revoked)" : " — you may now remove it from .env"}`);
    }
    if (!this.configured) console.warn("⚠ auth: no admin password yet — set BAMBU_ADMIN_PASSWORD and restart; the API stays locked until then");
    this.db.purgeExpired(new Date().toISOString());
  }

  get enabled() {
    return this.cfg.enabled;
  }
  /** false = auth on but no password set: everything except health/status is locked */
  get configured() {
    return !this.cfg.enabled || !!this.db.getKv(KV_PASSWORD);
  }

  clientIp(get: HeaderGetter, remote?: string): string {
    if (this.cfg.trustProxy) {
      const fwd = get("x-forwarded-for")?.split(",")[0]?.trim();
      if (fwd) return fwd;
    }
    return (remote ?? "unknown").replace(/^::ffff:/, "");
  }

  isHttps(get: HeaderGetter): boolean {
    return this.cfg.trustProxy && get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
  }

  secureCookie(get: HeaderGetter): boolean {
    return this.cfg.cookieSecure === "always" || (this.cfg.cookieSecure === "auto" && this.isHttps(get));
  }

  /** Same-origin check for cookie-authenticated browsers (CSRF / cross-site WebSocket). */
  originAllowed(get: HeaderGetter): boolean {
    const origin = get("origin");
    if (!origin || origin === "null") return !origin;
    if (this.cfg.allowedOrigins.includes(origin)) return true;
    const host = (this.cfg.trustProxy && get("x-forwarded-host")) || get("host");
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  // ---- identify a request ----------------------------------------------------

  resolve(get: HeaderGetter, remote?: string): Principal | null {
    if (!this.cfg.enabled) return { kind: "open" };
    if (!this.configured) return null;
    const bearer = get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (bearer) return this.resolveBearer(bearer, this.clientIp(get, remote));
    const cookie = parseCookies(get("cookie"))[SESSION_COOKIE];
    return cookie ? this.resolveSession(cookie, this.clientIp(get, remote)) : null;
  }

  /**
   * One password for everything: MCP clients send the admin password as a
   * Bearer credential. scrypt is deliberately slow, so a successful check is
   * remembered until the password changes; failures count towards the same
   * brute-force limit as the login form.
   */
  private resolveBearer(password: string, ip: string): Principal | null {
    const stored = this.db.getKv(KV_PASSWORD);
    if (!stored) return null;
    const digest = sha256(password);
    if (this.bearerOk && this.bearerOk.digest === digest && this.bearerOk.stored === stored) return { kind: "bearer" };
    if (this.limiter.check(ip) > 0) return null;
    if (!verifyPasswordSync(password, stored)) {
      this.limiter.fail(ip);
      this.db.addEvent(null, "auth:bearer_failed", { ip });
      return null;
    }
    this.limiter.succeed(ip);
    this.bearerOk = { digest, stored };
    return { kind: "bearer" };
  }

  private resolveSession(token: string, ip: string): Principal | null {
    const hash = sha256(token);
    const row = this.db.getSession(hash);
    const now = Date.now();
    if (!row) return null;
    if (Date.parse(row.expires_at) < now) {
      this.db.deleteSession(hash);
      return null;
    }
    if (now - Date.parse(row.last_seen_at) > TOUCH_EVERY_MS || row.ip !== ip) {
      this.db.touchSession(hash, new Date(now).toISOString(), new Date(now + SESSION_TTL_MS).toISOString(), ip);
    }
    return { kind: "session", tokenHash: hash };
  }

  // ---- login / sessions --------------------------------------------------------

  async login(password: string, ip: string, userAgent?: string): Promise<{ token: string; maxAgeSec: number }> {
    if (!this.cfg.enabled) throw httpError(400, "认证已关闭（BAMBU_AUTH=0）");
    const stored = this.db.getKv(KV_PASSWORD);
    if (!stored) throw httpError(503, "尚未设置管理员密码：在服务器 .env 中设置 BAMBU_ADMIN_PASSWORD 后重启");
    const wait = this.limiter.check(ip);
    if (wait > 0) throw httpError(429, `尝试次数过多，请 ${Math.ceil(wait / 60)} 分钟后再试`, { retryAfter: wait });
    if (!(await verifyPassword(password, stored))) {
      this.limiter.fail(ip);
      this.db.addEvent(null, "auth:login_failed", { ip });
      throw httpError(401, "密码错误");
    }
    this.limiter.succeed(ip);
    const token = randomToken();
    const now = new Date();
    this.db.insertSession({
      token_hash: sha256(token),
      created_at: now.toISOString(),
      last_seen_at: now.toISOString(),
      expires_at: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      ip,
      user_agent: userAgent?.slice(0, 300) ?? null,
    });
    this.db.addEvent(null, "auth:login", { ip });
    return { token, maxAgeSec: SESSION_TTL_MS / 1000 };
  }

  logout(p: Principal | null) {
    if (p?.kind === "session") this.db.deleteSession(p.tokenHash);
  }

  sessions(current: Principal | null): Array<Omit<SessionRow, "token_hash"> & { id: string; current: boolean }> {
    return this.db.listSessions().map(({ token_hash, ...s }) => ({
      ...s,
      id: token_hash.slice(0, 16),
      current: current?.kind === "session" && current.tokenHash === token_hash,
    }));
  }

  /** Sign out every other browser (e.g. after a suspected leak over plain HTTP). */
  revokeOtherSessions(current: Principal | null) {
    this.db.deleteSessionsExcept(current?.kind === "session" ? current.tokenHash : null);
  }

  async changePassword(current: Principal | null, oldPw: string, newPw: string) {
    const stored = this.db.getKv(KV_PASSWORD);
    if (!stored || !(await verifyPassword(oldPw, stored))) throw httpError(401, "当前密码错误");
    if (newPw.length < 8) throw httpError(400, "新密码至少 8 位");
    this.db.setKv(KV_PASSWORD, await hashPassword(newPw));
    this.revokeOtherSessions(current);
  }

}

export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}

export function clearedCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** Node IncomingMessage headers → HeaderGetter */
export function nodeHeaders(headers: Record<string, string | string[] | undefined>): HeaderGetter {
  return (name) => {
    const v = headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  };
}
