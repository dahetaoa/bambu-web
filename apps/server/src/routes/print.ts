import { Hono } from "hono";
import type { AppContext } from "../services/context.js";
import { planPrint, publicPlan, startPrint, printSdFile, publicPrint } from "../services/printing.js";
import { errorResponse } from "../util.js";

/** Print planning/start + history. Logic lives in services/printing.ts (shared with MCP). */
export function printRoutes(ctx: AppContext) {
  const { db } = ctx;
  const app = new Hono();

  /** Preview plate + mapping without printing. */
  app.post("/plan", async (c) => {
    try {
      return c.json(publicPlan(planPrint(ctx, await c.req.json())));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/start", async (c) => {
    try {
      const { print, response, summary } = await startPrint(ctx, await c.req.json(), "web");
      return c.json({ print: publicPrint(print), response, summary }, 201);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  /** Start a sliced 3MF that is already on the SD card. */
  app.post("/sd-file", async (c) => {
    try {
      const { print, response, summary } = await printSdFile(ctx, await c.req.json(), "web");
      return c.json({ print: publicPrint(print), response, summary }, 201);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/history", (c) => c.json(db.listPrints().map(publicPrint)));
  app.get("/history/:id", (c) => {
    const p = db.getPrint(c.req.param("id"));
    return p ? c.json(publicPrint(p)) : c.json({ error: "not found" }, 404);
  });
  app.delete("/history/:id", (c) => {
    db.deletePrint(c.req.param("id"));
    return c.json({ ok: true });
  });
  app.get("/events", (c) => c.json(db.listEvents()));

  return app;
}
