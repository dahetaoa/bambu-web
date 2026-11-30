import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolvePrinter, controlPrint, sendGcode, setTemperature, skipObjects, BLOCKED_GCODE, TEMP_LIMITS } from "../../services/printers.js";
import { SPEED_LEVEL_TEXT } from "@bambu-web/core";
import { commandResult, printerArg, run, type McpCtx } from "./common.js";

const SPEEDS = { silent: 1, standard: 2, sport: 3, ludicrous: 4 } as const;

export function registerControlTools(server: McpServer, m: McpCtx) {
  const { printers, db } = m.app;
  const printer = (ref?: string) => resolvePrinter(printers, ref);

  const control = (action: "pause" | "resume" | "stop", title: string, label: string, description: string) =>
    server.registerTool(
      `${action}_print`,
      { title, description, inputSchema: { printer: printerArg }, annotations: action === "stop" ? { destructiveHint: true } : {} },
      run(async ({ printer: ref }: { printer?: string }) => commandResult(label, await controlPrint(db, printer(ref), action, "mcp"))),
    );
  control("pause", "Pause print", "暂停打印", "Pause the current print.");
  control("resume", "Resume print", "继续打印", "Resume a paused print.");
  control("stop", "Stop print", "停止打印", "Stop/cancel the current print. WARNING: this cannot be undone.");

  server.registerTool(
    "skip_objects",
    {
      title: "Skip objects",
      description: "Skip specific objects during a multi-object print; they will not be printed. Object ids are the ones inspect_model lists per plate.",
      inputSchema: { printer: printerArg, object_ids: z.array(z.number().int()).min(1).describe("Object identify ids to skip") },
      annotations: { destructiveHint: true },
    },
    run(async ({ printer: ref, object_ids }: { printer?: string; object_ids: number[] }) => commandResult(`跳过对象 ${object_ids.join(", ")}`, await skipObjects(db, printer(ref), object_ids, "mcp"))),
  );

  server.registerTool(
    "set_speed",
    {
      title: "Print speed",
      description: "Set the print speed profile: silent (50%), standard (100%), sport (124%), ludicrous (166%).",
      inputSchema: { printer: printerArg, profile: z.enum(["silent", "standard", "sport", "ludicrous"]) },
    },
    run(async ({ printer: ref, profile }: { printer?: string; profile: keyof typeof SPEEDS }) => {
      const level = SPEEDS[profile];
      return commandResult(`速度设为${SPEED_LEVEL_TEXT[level]}`, await printer(ref).printer.setSpeed(level));
    }),
  );

  server.registerTool(
    "set_light",
    {
      title: "Lights",
      description: "Turn the chamber light (or the work light, where fitted) on or off.",
      inputSchema: { printer: printerArg, light: z.enum(["chamber_light", "work_light"]).default("chamber_light"), on: z.boolean() },
    },
    run(async ({ printer: ref, light, on }: { printer?: string; light: "chamber_light" | "work_light"; on: boolean }) =>
      commandResult(`${light === "chamber_light" ? "照明灯" : "工作灯"}${on ? "开" : "关"}`, await printer(ref).printer.setLight(light, on)),
    ),
  );

  server.registerTool(
    "set_temperature",
    {
      title: "Heater temperature",
      description: `Set nozzle or bed target temperature (0 turns the heater off). Limits: nozzle ≤ ${TEMP_LIMITS.nozzle}°C, bed ≤ ${TEMP_LIMITS.bed}°C.`,
      inputSchema: { printer: printerArg, target: z.enum(["nozzle", "bed"]), temperature: z.number().describe("Target °C, 0 = off") },
    },
    run(async ({ printer: ref, target, temperature }: { printer?: string; target: "nozzle" | "bed"; temperature: number }) =>
      commandResult(`${target === "nozzle" ? "喷嘴" : "热床"}目标 ${Math.round(temperature)}°C`, await setTemperature(db, printer(ref), target, temperature, "mcp")),
    ),
  );

  server.registerTool(
    "send_gcode",
    {
      title: "Send G-code",
      description: `Send raw G-code (one or more lines) to a printer. Blocked for safety: ${BLOCKED_GCODE.join(", ")}.`,
      inputSchema: { printer: printerArg, gcode: z.string().min(1).max(2000).describe("e.g. 'G28' or 'M106 P1 S255'") },
      annotations: { destructiveHint: true },
    },
    run(async ({ printer: ref, gcode }: { printer?: string; gcode: string }) => commandResult(`G-code ${gcode.split("\n")[0]}${gcode.includes("\n") ? " …" : ""}`, await sendGcode(db, printer(ref), gcode, "mcp"))),
  );

  server.registerTool(
    "set_timelapse",
    {
      title: "Timelapse",
      description: "Enable or disable timelapse recording for upcoming prints.",
      inputSchema: { printer: printerArg, enabled: z.boolean() },
    },
    run(async ({ printer: ref, enabled }: { printer?: string; enabled: boolean }) => commandResult(`延时摄影${enabled ? "开" : "关"}`, await printer(ref).printer.setTimelapse(enabled))),
  );

  server.registerTool(
    "set_recording",
    {
      title: "Camera recording",
      description: "Enable or disable the camera's continuous recording to the SD card.",
      inputSchema: { printer: printerArg, enabled: z.boolean() },
    },
    run(async ({ printer: ref, enabled }: { printer?: string; enabled: boolean }) => commandResult(`录像${enabled ? "开" : "关"}`, await printer(ref).printer.setRecording(enabled))),
  );

  server.registerTool(
    "load_filament",
    {
      title: "Load filament",
      description: "Load filament from a tray into the extruder. Tray numbers come from get_status (AMS trays 0–15 = unit*4+slot, external spool 254).",
      inputSchema: { printer: printerArg, tray: z.number().int().min(0).max(255), temperature: z.number().int().optional().describe("Nozzle temperature to load at; default from the tray's filament") },
    },
    run(async ({ printer: ref, tray, temperature }: { printer?: string; tray: number; temperature?: number }) => commandResult(`从 tray ${tray} 进料`, await printer(ref).printer.changeFilament(tray, temperature))),
  );

  server.registerTool(
    "unload_filament",
    {
      title: "Unload filament",
      description: "Unload the current filament from the extruder.",
      inputSchema: { printer: printerArg },
    },
    run(async ({ printer: ref }: { printer?: string }) => commandResult("退料", await printer(ref).printer.unloadFilament())),
  );
}
