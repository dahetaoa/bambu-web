/**
 * Robust AMS mapping: match a plate's required filaments (type/color/SKU)
 * against the live AMS inventory. Never silently falls back to tray 0 —
 * an unmatchable filament is a hard error with a readable explanation.
 *
 * Tray value convention (matches Bambu Studio / firmware):
 *   0-15    absolute tray index (AMS 0 trays 0-3 = 0-3, AMS 1 = 4-7, ...)
 *   128-253 AMS-HT slots (128 + n)
 *   254     external spool
 *   -1/255  unused project filament slot
 */

export interface AmsTray {
  amsId: number;
  trayId: number;
  /** absolute tray value used in ams_mapping */
  globalIndex: number;
  type: string;
  /** "#RRGGBB" or "" when unknown */
  color: string;
  trayInfoIdx: string;
  remainPercent?: number;
  source: "ams" | "ams-ht" | "external";
}

export interface RequiredFilament {
  /** 0-based project filament position */
  position: number;
  type: string;
  color: string;
  trayInfoIdx: string;
}

export interface FilamentMatch {
  position: number;
  tray: AmsTray;
  quality: "sku+color" | "type+color" | "color" | "close-color" | "only-candidate";
  note?: string;
}

function normColor(c: string | undefined): string {
  if (!c) return "";
  const hex = c.replace("#", "").toUpperCase();
  return hex.length >= 6 ? hex.substring(0, 6) : hex;
}

function normType(t: string | undefined): string {
  return (t || "").trim().toUpperCase();
}

function colorDistance(a: string, b: string): number {
  if (a.length < 6 || b.length < 6) return Infinity;
  const dr = parseInt(a.substring(0, 2), 16) - parseInt(b.substring(0, 2), 16);
  const dg = parseInt(a.substring(2, 4), 16) - parseInt(b.substring(2, 4), 16);
  const db = parseInt(a.substring(4, 6), 16) - parseInt(b.substring(4, 6), 16);
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/** RGB distance under which two colors are treated as "the same filament". */
const CLOSE_COLOR_THRESHOLD = 48;

/**
 * Flatten the printer's MQTT status into a tray inventory.
 * Handles multiple AMS units, AMS-HT (ids >= 128) and the external spool.
 */
export function collectTrays(status: any): AmsTray[] {
  const trays: AmsTray[] = [];

  for (const ams of status?.ams?.ams ?? []) {
    const amsId = parseInt(ams.id, 10);
    if (!Number.isInteger(amsId)) continue;
    const isHt = amsId >= 128;
    for (const tray of ams.tray ?? []) {
      const trayId = parseInt(tray.id, 10);
      if (!Number.isInteger(trayId)) continue;
      const type = (tray.tray_type || "").trim();
      if (!type) continue; // empty slot
      trays.push({
        amsId,
        trayId,
        globalIndex: isHt ? amsId + trayId : amsId * 4 + trayId,
        type,
        color: normColor(tray.tray_color),
        trayInfoIdx: (tray.tray_info_idx || "").trim(),
        remainPercent:
          typeof tray.remain === "number" && tray.remain >= 0
            ? tray.remain
            : undefined,
        source: isHt ? "ams-ht" : "ams",
      });
    }
  }

  const vt = status?.vt_tray;
  if (vt && (vt.tray_type || "").trim()) {
    trays.push({
      amsId: 254,
      trayId: 254,
      globalIndex: 254,
      type: (vt.tray_type || "").trim(),
      color: normColor(vt.tray_color),
      trayInfoIdx: (vt.tray_info_idx || "").trim(),
      source: "external",
    });
  }

  return trays;
}

function describeTray(t: AmsTray): string {
  const loc =
    t.source === "external"
      ? "External spool"
      : t.source === "ams-ht"
        ? `AMS-HT ${t.amsId - 128}`
        : `AMS ${t.amsId} slot ${t.trayId + 1}`;
  const sku = t.trayInfoIdx ? ` ${t.trayInfoIdx}` : "";
  const remain =
    t.remainPercent !== undefined ? `, ${t.remainPercent}% left` : "";
  return `${loc}: ${t.type}${sku} #${t.color || "??????"}${remain} (tray value ${t.globalIndex})`;
}

function describeRequired(r: RequiredFilament): string {
  const sku = r.trayInfoIdx ? ` ${r.trayInfoIdx}` : "";
  return `slot ${r.position + 1}: ${r.type || "unknown type"}${sku} ${r.color || "(no color)"}`;
}

export class AmsMatchError extends Error {
  constructor(
    message: string,
    public readonly required: RequiredFilament[],
    public readonly inventory: AmsTray[],
  ) {
    super(message);
    this.name = "AmsMatchError";
  }
}

/**
 * Match every required filament to a tray. Throws AmsMatchError when any
 * filament has no safe match — never guesses.
 */
export function matchFilaments(
  required: RequiredFilament[],
  trays: AmsTray[],
): FilamentMatch[] {
  const matches: FilamentMatch[] = [];
  const failures: string[] = [];
  const usedByDifferentColor = new Map<number, string>();

  for (const req of required) {
    const reqType = normType(req.type);
    const reqColor = normColor(req.color);
    const reqSku = (req.trayInfoIdx || "").trim();

    const candidates = trays.filter((t) => {
      // A tray already claimed by a different required color can't be reused
      const claimed = usedByDifferentColor.get(t.globalIndex);
      if (claimed !== undefined && claimed !== reqColor) return false;
      return reqType === "" || normType(t.type) === reqType;
    });

    let best: FilamentMatch | undefined;

    const pick = (
      pool: AmsTray[],
      quality: FilamentMatch["quality"],
      note?: string,
    ): FilamentMatch | undefined => {
      if (pool.length === 0) return undefined;
      const sorted = [...pool].sort(
        (a, b) =>
          (b.remainPercent ?? -1) - (a.remainPercent ?? -1) ||
          a.globalIndex - b.globalIndex,
      );
      return { position: req.position, tray: sorted[0], quality, note };
    };

    if (reqColor) {
      const colorExact = candidates.filter((t) => t.color === reqColor);
      best =
        pick(
          colorExact.filter((t) => reqSku && t.trayInfoIdx === reqSku),
          "sku+color",
        ) ??
        pick(colorExact, reqType ? "type+color" : "color");

      if (!best) {
        const scored = candidates
          .map((t) => ({ t, d: colorDistance(t.color, reqColor) }))
          .filter((x) => x.d <= CLOSE_COLOR_THRESHOLD)
          .sort((a, b) => a.d - b.d);
        if (scored.length > 0) {
          best = {
            position: req.position,
            tray: scored[0].t,
            quality: "close-color",
            note: `no exact color match; using closest color #${scored[0].t.color} (distance ${Math.round(scored[0].d)}) for requested ${req.color}`,
          };
        }
      }
    } else if (candidates.length === 1) {
      best = pick(candidates, "only-candidate", "file declares no color; single tray of matching type");
    }

    if (best) {
      matches.push(best);
      usedByDifferentColor.set(best.tray.globalIndex, reqColor);
    } else {
      failures.push(describeRequired(req));
    }
  }

  if (failures.length > 0) {
    const inventoryText =
      trays.length > 0
        ? trays.map((t) => `  - ${describeTray(t)}`).join("\n")
        : "  (no filament loaded in any AMS tray or external spool)";
    throw new AmsMatchError(
      `Cannot safely map ${failures.length} filament(s) to AMS trays:\n` +
        failures.map((f) => `  - needs ${f}`).join("\n") +
        `\nLoaded filament:\n${inventoryText}\n` +
        `Fix: load the required filament, or pass ams_mapping explicitly ` +
        `(index = project filament slot, value = tray: 0-3 AMS0, 4-7 AMS1, 254 external, -1 unused), ` +
        `or set use_ams=false to print from the external spool.`,
      required,
      trays,
    );
  }

  return matches;
}

/**
 * Expand matches into the project-level ams_mapping array the firmware
 * expects: one entry per project filament slot, -1 for unused slots.
 */
export function buildAmsMapping(
  matches: FilamentMatch[],
  projectFilamentCount: number,
): number[] {
  const len = Math.max(
    projectFilamentCount,
    ...matches.map((m) => m.position + 1),
    1,
  );
  const mapping = Array<number>(len).fill(-1);
  for (const m of matches) mapping[m.position] = m.tray.globalIndex;
  return mapping;
}

/** External-spool mapping: every used slot pulls from tray 254. */
export function buildExternalMapping(
  usedPositions: number[],
  projectFilamentCount: number,
): number[] {
  const len = Math.max(
    projectFilamentCount,
    ...usedPositions.map((p) => p + 1),
    1,
  );
  const mapping = Array<number>(len).fill(-1);
  for (const p of usedPositions) mapping[p] = 254;
  return mapping;
}

/** H2-series companion format: ams_mapping2 = per-slot {ams_id, slot_id}. */
export function toAmsMapping2(
  mapping: number[],
): Array<{ ams_id: number; slot_id: number }> {
  return mapping.map((v) => {
    if (v < 0 || v === 255) return { ams_id: 255, slot_id: 255 };
    if (v === 254) return { ams_id: 254, slot_id: 254 };
    if (v >= 128) return { ams_id: 128, slot_id: v - 128 };
    return { ams_id: Math.floor(v / 4), slot_id: v % 4 };
  });
}

/** Human-readable mapping summary for tool output. */
export function describeMatches(matches: FilamentMatch[]): string {
  return matches
    .map((m) => {
      const note = m.note ? ` — ${m.note}` : "";
      return `  - project slot ${m.position + 1} → ${describeTray(m.tray)} [${m.quality}]${note}`;
    })
    .join("\n");
}
