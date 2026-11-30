import { DatabaseSync } from "node:sqlite";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

export interface ModelRow {
  id: string;
  name: string;
  filename: string;
  ext: string;
  size: number;
  sha256: string;
  path: string;
  created_at: string;
  meta: string | null;
}
export interface SliceRow {
  id: string;
  model_id: string;
  printer_id: string | null;
  preset_id: string | null;
  settings: string; // json
  output_path: string | null;
  status: "queued" | "running" | "done" | "failed";
  error: string | null;
  info: string | null; // json ThreeMfInfo summary
  log: string | null;
  /** web | mcp (null on rows created before the column existed) */
  source?: string | null;
  created_at: string;
  finished_at: string | null;
}
export interface PrintRow {
  id: string;
  printer_id: string;
  slice_id: string | null;
  model_id: string | null;
  file_name: string;
  subtask_name: string;
  params: string; // json
  status: string; // started|running|finished|failed|stopped|unknown
  progress: number;
  started_at: string;
  finished_at: string | null;
  est_seconds: number | null;
  weight_grams: number | null;
  thumbnail: string | null;
  note: string | null;
  /** web | mcp | external */
  source?: string | null;
}

export interface SessionRow {
  token_hash: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  ip: string | null;
  user_agent: string | null;
}
export interface TransferRow {
  token_hash: string;
  kind: string; // upload | download
  /** json: upload {filename, maxBytes} / download {file, name} */
  target: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

export class Db {
  private db: DatabaseSync;
  constructor(dataDir: string) {
    this.db = new DatabaseSync(path.join(dataDir, "bambu-web.sqlite"));
    this.db.exec("PRAGMA journal_mode = WAL");
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, filename TEXT NOT NULL, ext TEXT NOT NULL,
        size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL,
        created_at TEXT NOT NULL, meta TEXT
      );
      CREATE TABLE IF NOT EXISTS slices (
        id TEXT PRIMARY KEY, model_id TEXT NOT NULL, printer_id TEXT, preset_id TEXT,
        settings TEXT NOT NULL, output_path TEXT, status TEXT NOT NULL, error TEXT, info TEXT, log TEXT,
        created_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS prints (
        id TEXT PRIMARY KEY, printer_id TEXT NOT NULL, slice_id TEXT, model_id TEXT,
        file_name TEXT NOT NULL, subtask_name TEXT NOT NULL, params TEXT NOT NULL,
        status TEXT NOT NULL, progress REAL NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL, finished_at TEXT, est_seconds INTEGER, weight_grams REAL,
        thumbnail TEXT, note TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, printer_id TEXT, at TEXT NOT NULL,
        kind TEXT NOT NULL, data TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_prints_started ON prints(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_slices_model ON slices(model_id);
      CREATE TABLE IF NOT EXISTS print_settings (
        printer_id TEXT PRIMARY KEY, settings TEXT NOT NULL
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL, ip TEXT, user_agent TEXT
      );
      CREATE TABLE IF NOT EXISTS transfers (
        token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
      );
    `);
    this.addColumn("slices", "source", "TEXT");
    this.addColumn("prints", "source", "TEXT");
  }

  private addColumn(table: string, column: string, type: string) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  // models
  getPrintSettings(printerId: string): Record<string, unknown> | null {
    const row = this.db.prepare("SELECT settings FROM print_settings WHERE printer_id = ?").get(printerId) as { settings: string } | undefined;
    return row ? JSON.parse(row.settings) : null;
  }
  savePrintSettings(printerId: string, settings: Record<string, unknown>) {
    this.db.prepare("INSERT INTO print_settings (printer_id, settings) VALUES (?, ?) ON CONFLICT(printer_id) DO UPDATE SET settings = excluded.settings")
      .run(printerId, JSON.stringify(settings));
  }

  insertModel(m: Omit<ModelRow, "id" | "created_at">): ModelRow {
    const row: ModelRow = { id: randomUUID(), created_at: new Date().toISOString(), ...m };
    this.db
      .prepare("INSERT INTO models (id,name,filename,ext,size,sha256,path,created_at,meta) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(row.id, row.name, row.filename, row.ext, row.size, row.sha256, row.path, row.created_at, row.meta);
    return row;
  }
  listModels(limit = 100): ModelRow[] {
    return this.db.prepare("SELECT * FROM models ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as ModelRow[];
  }
  getModel(id: string): ModelRow | undefined {
    return this.db.prepare("SELECT * FROM models WHERE id = ?").get(id) as unknown as ModelRow | undefined;
  }
  findModelBySha(sha: string): ModelRow | undefined {
    return this.db.prepare("SELECT * FROM models WHERE sha256 = ?").get(sha) as unknown as ModelRow | undefined;
  }
  deleteModel(id: string) {
    this.db.prepare("DELETE FROM models WHERE id = ?").run(id);
  }
  updateModelMeta(id: string, meta: unknown) {
    this.db.prepare("UPDATE models SET meta = ? WHERE id = ?").run(JSON.stringify(meta), id);
  }

  // slices
  insertSlice(s: Omit<SliceRow, "id" | "created_at" | "finished_at">): SliceRow {
    const row: SliceRow = { id: randomUUID(), created_at: new Date().toISOString(), finished_at: null, source: null, ...s };
    this.db
      .prepare(
        "INSERT INTO slices (id,model_id,printer_id,preset_id,settings,output_path,status,error,info,log,source,created_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(row.id, row.model_id, row.printer_id, row.preset_id, row.settings, row.output_path, row.status, row.error, row.info, row.log, row.source ?? null, row.created_at, row.finished_at);
    return row;
  }
  updateSlice(id: string, patch: Partial<SliceRow>) {
    const keys = Object.keys(patch) as (keyof SliceRow)[];
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db.prepare(`UPDATE slices SET ${sets} WHERE id = ?`).run(...keys.map((k) => patch[k] as never), id);
  }
  getSlice(id: string): SliceRow | undefined {
    return this.db.prepare("SELECT * FROM slices WHERE id = ?").get(id) as unknown as SliceRow | undefined;
  }
  listSlices(modelId?: string, limit = 50): SliceRow[] {
    return (
      modelId
        ? this.db.prepare("SELECT * FROM slices WHERE model_id = ? ORDER BY created_at DESC LIMIT ?").all(modelId, limit)
        : this.db.prepare("SELECT * FROM slices ORDER BY created_at DESC LIMIT ?").all(limit)
    ) as unknown as SliceRow[];
  }

  // prints
  insertPrint(p: Omit<PrintRow, "id">): PrintRow {
    const row: PrintRow = { id: randomUUID(), source: null, ...p };
    this.db
      .prepare(
        "INSERT INTO prints (id,printer_id,slice_id,model_id,file_name,subtask_name,params,status,progress,started_at,finished_at,est_seconds,weight_grams,thumbnail,note,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(row.id, row.printer_id, row.slice_id, row.model_id, row.file_name, row.subtask_name, row.params, row.status, row.progress, row.started_at, row.finished_at, row.est_seconds, row.weight_grams, row.thumbnail, row.note, row.source ?? null);
    return row;
  }
  updatePrint(id: string, patch: Partial<PrintRow>) {
    const keys = Object.keys(patch) as (keyof PrintRow)[];
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db.prepare(`UPDATE prints SET ${sets} WHERE id = ?`).run(...keys.map((k) => patch[k] as never), id);
  }
  listPrints(limit = 100): PrintRow[] {
    return this.db.prepare("SELECT * FROM prints ORDER BY started_at DESC LIMIT ?").all(limit) as unknown as PrintRow[];
  }
  getPrint(id: string): PrintRow | undefined {
    return this.db.prepare("SELECT * FROM prints WHERE id = ?").get(id) as unknown as PrintRow | undefined;
  }
  /** The most recent print for a printer that is not finished yet. */
  activePrint(printerId: string): PrintRow | undefined {
    return this.db
      .prepare("SELECT * FROM prints WHERE printer_id = ? AND status IN ('started','running') ORDER BY started_at DESC LIMIT 1")
      .get(printerId) as unknown as PrintRow | undefined;
  }
  deletePrint(id: string) {
    this.db.prepare("DELETE FROM prints WHERE id = ?").run(id);
  }

  // events
  addEvent(printerId: string | null, kind: string, data?: unknown) {
    this.db.prepare("INSERT INTO events (printer_id, at, kind, data) VALUES (?,?,?,?)").run(printerId, new Date().toISOString(), kind, data === undefined ? null : JSON.stringify(data));
  }
  listEvents(limit = 200) {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit);
  }

  // key/value (auth settings)
  getKv(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }
  setKv(key: string, value: string) {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // browser sessions (only token hashes are stored)
  insertSession(s: SessionRow) {
    this.db.prepare("INSERT INTO sessions (token_hash,created_at,last_seen_at,expires_at,ip,user_agent) VALUES (?,?,?,?,?,?)")
      .run(s.token_hash, s.created_at, s.last_seen_at, s.expires_at, s.ip, s.user_agent);
  }
  getSession(tokenHash: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(tokenHash) as unknown as SessionRow | undefined;
  }
  touchSession(tokenHash: string, lastSeen: string, expires: string, ip: string | null) {
    this.db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ?, ip = ? WHERE token_hash = ?").run(lastSeen, expires, ip, tokenHash);
  }
  listSessions(): SessionRow[] {
    return this.db.prepare("SELECT * FROM sessions ORDER BY last_seen_at DESC").all() as unknown as SessionRow[];
  }
  deleteSession(tokenHash: string) {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }
  deleteSessionsExcept(tokenHash: string | null) {
    this.db.prepare("DELETE FROM sessions WHERE token_hash != ?").run(tokenHash ?? "");
  }
  purgeExpired(now: string) {
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
    this.db.prepare("DELETE FROM transfers WHERE expires_at < ?").run(now);
  }

  // one-time upload/download links
  insertTransfer(t: TransferRow) {
    this.db.prepare("INSERT INTO transfers (token_hash,kind,target,created_at,expires_at,used_at) VALUES (?,?,?,?,?,?)")
      .run(t.token_hash, t.kind, t.target, t.created_at, t.expires_at, t.used_at);
  }
  getTransfer(tokenHash: string): TransferRow | undefined {
    return this.db.prepare("SELECT * FROM transfers WHERE token_hash = ?").get(tokenHash) as unknown as TransferRow | undefined;
  }
  /** Atomically claim a single-use transfer; false when already used. */
  claimTransfer(tokenHash: string, at: string): boolean {
    return Number(this.db.prepare("UPDATE transfers SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(at, tokenHash).changes) > 0;
  }
}
