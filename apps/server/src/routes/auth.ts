import { Hono } from "hono";
import { z } from "zod";
import { sessionCookie, clearedCookie, type Auth, type HeaderGetter } from "../auth/auth.js";
import { principalOf, remoteAddress } from "../auth/middleware.js";
import { httpError } from "../services/context.js";
import { errorResponse } from "../util.js";

/** Login, signed-in devices and the admin password (the one credential for web and MCP). */
export function authRoutes(auth: Auth) {
  const app = new Hono();

  app.get("/status", (c) => {
    const get: HeaderGetter = (n) => c.req.header(n);
    const p = auth.resolve(get, remoteAddress(c.env));
    return c.json({ enabled: auth.enabled, configured: auth.configured, authenticated: !!p, via: p?.kind ?? null, https: auth.isHttps(get) });
  });

  app.post("/login", async (c) => {
    try {
      const get: HeaderGetter = (n) => c.req.header(n);
      if (!auth.originAllowed(get)) throw httpError(403, "跨站请求被拒绝");
      const { password } = z.object({ password: z.string().min(1).max(200) }).parse(await c.req.json());
      const { token, maxAgeSec } = await auth.login(password, auth.clientIp(get, remoteAddress(c.env)), c.req.header("user-agent"));
      c.header("Set-Cookie", sessionCookie(token, maxAgeSec, auth.secureCookie(get)));
      return c.json({ ok: true });
    } catch (e) {
      const retry = (e as { retryAfter?: number }).retryAfter;
      if (retry) c.header("Retry-After", String(retry));
      return errorResponse(c, e);
    }
  });

  app.post("/logout", (c) => {
    auth.logout(principalOf(c.req.raw));
    c.header("Set-Cookie", clearedCookie(auth.secureCookie((n) => c.req.header(n))));
    return c.json({ ok: true });
  });

  app.get("/sessions", (c) => {
    try {
      return c.json(auth.sessions(principalOf(c.req.raw)));
    } catch (e) {
      return errorResponse(c, e);
    }
  });
  app.post("/sessions/revoke-others", (c) => {
    try {
      auth.revokeOtherSessions(principalOf(c.req.raw));
      return c.json({ ok: true });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/password", async (c) => {
    try {
      const p = principalOf(c.req.raw);
      const body = z.object({ current: z.string(), next: z.string().max(200) }).parse(await c.req.json());
      await auth.changePassword(p, body.current, body.next);
      return c.json({ ok: true });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  return app;
}
