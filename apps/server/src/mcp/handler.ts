import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { nodeHeaders, type Auth } from "../auth/auth.js";
import type { AppContext } from "../services/context.js";
import { buildMcpServer } from "./server.js";

const MCP_RE = /^\/mcp\/?(?:\?.*)?$/;
const MAX_BODY = 4 * 1024 * 1024;

export function isMcpRequest(req: IncomingMessage) {
  return !!req.url && MCP_RE.test(req.url);
}

/** Base URL clients should use for links we hand out (curl commands). */
export function externalBaseUrl(app: AppContext, auth: Auth, req: IncomingMessage): string {
  if (app.cfg.publicUrl) return app.cfg.publicUrl;
  const get = nodeHeaders(req.headers);
  const host = (auth.cfg.trustProxy && get("x-forwarded-host")) || get("host") || `127.0.0.1:${app.cfg.port}`;
  return `${auth.isHttps(get) ? "https" : "http"}://${host}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("request too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

/**
 * Streamable HTTP MCP endpoint, handled at the raw http.Server level like the
 * MJPEG stream (Hono's response wrapping is unsafe for streamed responses).
 * Stateless: every POST builds a fresh McpServer; all state lives in the DB
 * and the printer manager. `Authorization: Bearer <admin password>` only —
 * browser cookies are refused so a web page can never drive /mcp.
 */
export async function handleMcp(req: IncomingMessage, res: ServerResponse, app: AppContext, auth: Auth) {
  const get = nodeHeaders(req.headers);
  if (!auth.configured) return sendJson(res, 503, { error: "admin password not configured (BAMBU_ADMIN_PASSWORD)" });
  const principal = auth.resolve(get, req.socket.remoteAddress);
  if (!principal || principal.kind === "session") {
    return sendJson(res, 401, { error: "send the admin password as `Authorization: Bearer <password>`" }, { "WWW-Authenticate": 'Bearer realm="bambu-web"' });
  }
  if (req.method !== "POST") {
    // Stateless server: no standalone SSE stream and no sessions to delete.
    return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }, { Allow: "POST" });
  }
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (e) {
    const status = (e as { status?: number }).status ?? 400;
    return sendJson(res, status, { jsonrpc: "2.0", error: { code: -32700, message: status === 413 ? "Request too large" : "Parse error" }, id: null });
  }
  const server = buildMcpServer({ app, principal, baseUrl: externalBaseUrl(app, auth, req) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error("mcp:", e);
    if (!res.headersSent) sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
}
