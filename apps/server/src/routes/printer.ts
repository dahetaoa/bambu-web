import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../services/context.js";
import { controlPrint, sendGcode, setTemperature, skipObjects } from "../services/printers.js";
import { errorResponse } from "../util.js";
import { DEFAULT_PRINT_SETTINGS, printSettingsPatch } from "../print-settings.js";

export function printerRoutes(ctx: AppContext) {
  const { printers, db } = ctx;
  const app = new Hono();

  app.get("/", (c) => c.json(printers.list()));

  app.get("/:id/print-settings", (c) => {
    try {
      const id = printers.get(c.req.param("id")).config.id;
      return c.json({ ...DEFAULT_PRINT_SETTINGS, ...db.getPrintSettings(id) });
    } catch (e) { return errorResponse(c, e); }
  });
  app.post("/:id/print-settings", async (c) => {
    try {
      const id = printers.get(c.req.param("id")).config.id;
      const parsed = printSettingsPatch.safeParse(await c.req.json());
      if (!parsed.success) return c.json({ error: parsed.error.issues.map((i) => i.message).join("；") }, 400);
      const settings = { ...DEFAULT_PRINT_SETTINGS, ...db.getPrintSettings(id), ...parsed.data };
      db.savePrintSettings(id, settings);
      return c.json(settings);
    } catch (e) { return errorResponse(c, e); }
  });

  app.get("/:id/status", (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      return c.json({ printer: printers.summary(h), status: h.printer.cachedStatus, statusAgeMs: h.printer.statusAge });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/:id/reconnect", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      await h.printer.reconnectNow().catch(() => {});
      return c.json(h.printer.connectionInfo);
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/:id/pushall", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      await h.printer.pushAll();
      return c.json({ ok: true });
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.get("/:id/version", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      return c.json(await h.printer.getVersion());
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  // --- print control ---
  const ctl = z.object({ action: z.enum(["pause", "resume", "stop"]) });
  app.post("/:id/control", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { action } = ctl.parse(await c.req.json());
      return c.json(await controlPrint(db, h, action));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/:id/speed", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { level } = z.object({ level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]) }).parse(await c.req.json());
      return c.json(await h.printer.setSpeed(level));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/:id/gcode", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { gcode } = z.object({ gcode: z.string().min(1).max(2000) }).parse(await c.req.json());
      return c.json(await sendGcode(db, h, gcode));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/:id/temperature", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { target, celsius } = z.object({ target: z.enum(["nozzle", "bed"]), celsius: z.number() }).parse(await c.req.json());
      return c.json(await setTemperature(db, h, target, celsius));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  app.post("/:id/skip-objects", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { ids } = z.object({ ids: z.array(z.number().int()).min(1) }).parse(await c.req.json());
      return c.json(await skipObjects(db, h, ids));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  // --- lights / camera toggles ---
  app.post("/:id/light", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { node, on } = z.object({ node: z.enum(["chamber_light", "work_light"]).default("chamber_light"), on: z.boolean() }).parse(await c.req.json());
      return c.json(await h.printer.setLight(node, on));
    } catch (e) {
      return errorResponse(c, e);
    }
  });
  app.post("/:id/timelapse", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { enabled } = z.object({ enabled: z.boolean() }).parse(await c.req.json());
      return c.json(await h.printer.setTimelapse(enabled));
    } catch (e) {
      return errorResponse(c, e);
    }
  });
  app.post("/:id/recording", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { enabled } = z.object({ enabled: z.boolean() }).parse(await c.req.json());
      return c.json(await h.printer.setRecording(enabled));
    } catch (e) {
      return errorResponse(c, e);
    }
  });
  app.post("/:id/xcam", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const body = z
        .object({
          module: z.enum(["first_layer_inspector", "spaghetti_detector", "buildplate_marker_detector", "printing_monitor"]),
          control: z.boolean(),
          print_halt: z.boolean().optional(),
          halt_print_sensitivity: z.enum(["low", "medium", "high"]).optional(),
        })
        .parse(await c.req.json());
      return c.json(await h.printer.setXcam(body.module, body.control, body));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  // --- AMS ---
  app.post("/:id/ams/filament", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const body = z
        .object({
          ams_id: z.number().int().min(0).max(255),
          tray_id: z.number().int().min(0).max(255),
          tray_info_idx: z.string(),
          tray_type: z.string().min(1),
          tray_color: z.string().regex(/^#?[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/),
          nozzle_temp_min: z.number().int().min(0).max(400),
          nozzle_temp_max: z.number().int().min(0).max(400),
          setting_id: z.string().optional(),
          tray_id_name: z.string().optional(),
        })
        .parse(await c.req.json());
      const res = await h.printer.setFilamentSetting(body);
      db.addEvent(h.config.id, "ams:filament_setting", body);
      return c.json(res);
    } catch (e) {
      return errorResponse(c, e);
    }
  });
  app.post("/:id/ams/load", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const { tray, temp } = z.object({ tray: z.number().int().min(0).max(255), temp: z.number().int().optional() }).parse(await c.req.json());
      return c.json(await h.printer.changeFilament(tray, temp));
    } catch (e) {
      return errorResponse(c, e);
    }
  });
  app.post("/:id/ams/unload", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      return c.json(await h.printer.unloadFilament());
    } catch (e) {
      return errorResponse(c, e);
    }
  });
  app.post("/:id/ams/settings", async (c) => {
    try {
      const h = printers.get(c.req.param("id"));
      const body = z
        .object({ ams_id: z.number().int(), startup_read_option: z.boolean().optional(), tray_read_option: z.boolean().optional(), calibrate_remain_flag: z.boolean().optional() })
        .parse(await c.req.json());
      return c.json(await h.printer.setAmsUserSetting(body.ams_id, body));
    } catch (e) {
      return errorResponse(c, e);
    }
  });

  return app;
}
