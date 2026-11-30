import type { MiddlewareHandler } from "hono";
import type { Auth, HeaderGetter, Principal } from "./auth.js";

/** Principal attached to each authenticated request (sub-apps read it via principalOf). */
const principals = new WeakMap<Request, Principal>();
export const principalOf = (req: Request): Principal | null => principals.get(req) ?? null;

const PUBLIC = [/^\/api\/health$/, /^\/api\/auth\/(status|login)$/, /^\/api\/transfer\/[^/]+$/];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

type NodeEnv = { incoming?: { socket?: { remoteAddress?: string } } };
export const remoteAddress = (env: unknown) => (env as NodeEnv | undefined)?.incoming?.socket?.remoteAddress;

/**
 * Gate for /api/*: a browser session cookie or `Authorization: Bearer <admin password>`.
 * Cookie-authenticated writes must also look like our own fetch() calls
 * (same Origin + JSON body or X-Requested-With) so a foreign page cannot
 * ride the session (CSRF).
 */
export function requireAuth(auth: Auth): MiddlewareHandler {
  return async (c, next) => {
    if (PUBLIC.some((re) => re.test(c.req.path))) return next();
    const get: HeaderGetter = (n) => c.req.header(n);
    if (!auth.configured) {
      return c.json({ error: "尚未设置管理员密码：在服务器 .env 中设置 BAMBU_ADMIN_PASSWORD 后重启", code: "AUTH_NOT_CONFIGURED" }, 503);
    }
    const p = auth.resolve(get, remoteAddress(c.env));
    if (!p) return c.json({ error: "未登录或登录已过期", code: "UNAUTHENTICATED" }, 401);
    if (p.kind === "session" && !SAFE_METHODS.has(c.req.method)) {
      const jsonBody = (c.req.header("content-type") ?? "").startsWith("application/json");
      if (!auth.originAllowed(get) || !(jsonBody || c.req.header("x-requested-with"))) {
        return c.json({ error: "跨站请求被拒绝", code: "CSRF" }, 403);
      }
    }
    principals.set(c.req.raw, p);
    return next();
  };
}
