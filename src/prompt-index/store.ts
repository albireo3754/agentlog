import { createHash } from "crypto";
import { mkdirSync } from "fs";
import { dirname, join } from "path";
import { configDir } from "../config.js";
import { classifyText, type Engine, type Launcher, type PromptKind } from "./classify.js";
import { openDb, type Db } from "./sqlite.js";

export interface PromptRecord {
  engine: Engine;
  launcher: Launcher;
  kind: PromptKind;
  sessionId: string;
  cwd: string;
  /** Human-readable session label: Paseo agent title, OpenBot agent name. */
  label?: string;
  /** Epoch milliseconds. */
  ts: number;
  text: string;
  /** Where the record was read from, e.g. "claude-jsonl", "codex-db". */
  origin: string;
  /** Stable key from the source (message uuid/id) when available. */
  sourceKey?: string;
}

export interface StoredPrompt extends PromptRecord {
  id: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  engine TEXT NOT NULL,
  launcher TEXT NOT NULL,
  kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  label TEXT,
  ts INTEGER NOT NULL,
  text TEXT NOT NULL,
  origin TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS prompts_ts ON prompts(ts);
CREATE INDEX IF NOT EXISTS prompts_session ON prompts(engine, session_id);
CREATE VIRTUAL TABLE IF NOT EXISTS prompts_fts USING fts5(text, content='prompts', content_rowid='rowid', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS prompts_ai AFTER INSERT ON prompts BEGIN
  INSERT INTO prompts_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS prompts_ad AFTER DELETE ON prompts BEGIN
  INSERT INTO prompts_fts(prompts_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function defaultDbPath(): string {
  return process.env.AGENTLOG_PROMPTS_DB ?? join(configDir(), "prompts.db");
}

export function openStore(path = defaultDbPath()): PromptStore {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = openDb(path);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec(SCHEMA);
  return new PromptStore(db);
}

export function promptId(record: PromptRecord): string {
  const key = record.sourceKey
    ? [record.engine, record.origin, record.sourceKey]
    : [record.engine, record.sessionId, record.ts, record.text];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 12);
}

export interface SearchOptions {
  terms: string[];
  /** Matches engine or launcher (e.g. "codex", "paseo"). */
  via?: string[];
  kinds?: PromptKind[];
  cwd?: string;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function ftsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/** Trigram FTS needs at least three characters; shorter terms fall back to LIKE. */
export function splitTerms(terms: string[]): { fts: string[]; like: string[] } {
  const clean = terms.map((t) => t.trim()).filter(Boolean);
  return {
    fts: clean.filter((t) => [...t].length >= 3),
    like: clean.filter((t) => [...t].length < 3),
  };
}

export class PromptStore {
  constructor(readonly db: Db) {}

  close(): void {
    this.db.close();
  }

  insert(record: PromptRecord): boolean {
    const id = promptId(record);
    const result = this.db.prepare(
      `INSERT OR IGNORE INTO prompts (id, engine, launcher, kind, session_id, cwd, label, ts, text, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, record.engine, record.launcher, record.kind, record.sessionId, record.cwd, record.label ?? null, record.ts, record.text, record.origin);
    return result.changes > 0;
  }

  hasSession(engine: Engine, sessionId: string, origin: string): boolean {
    return this.db.prepare("SELECT 1 FROM prompts WHERE engine = ? AND session_id = ? AND origin = ? LIMIT 1").get(engine, sessionId, origin) !== undefined;
  }

  getCursor(key: string): string | undefined {
    return this.db.prepare("SELECT value FROM cursors WHERE key = ?").get(key)?.["value"] as string | undefined;
  }

  setCursor(key: string, value: string): void {
    this.db.prepare("INSERT INTO cursors (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /**
   * Re-apply text rules to stored prompts. Rows are never re-read from source logs, because
   * Claude transcripts expire and this database may be the only copy left.
   * Text rules only add labels: a stored non-human kind from metadata (peer, automation) is kept.
   */
  reclassify(): { updated: number; removed: number } {
    let updated = 0;
    let removed = 0;
    const rows = this.db.prepare("SELECT id, kind, launcher, text FROM prompts").all();
    const del = this.db.prepare("DELETE FROM prompts WHERE id = ?");
    const upd = this.db.prepare("UPDATE prompts SET kind = ?, launcher = ? WHERE id = ?");
    for (const row of rows) {
      const kind = String(row["kind"]);
      if (kind === "command") continue; // stored text is already the extracted command
      const classified = classifyText(String(row["text"]));
      if (!classified) {
        del.run(row["id"]);
        removed++; // count calls: Bun's `changes` also counts FTS trigger writes
        continue;
      }
      const nextKind = classified.kind === "human" ? kind : classified.kind;
      const nextLauncher = classified.launcher ?? String(row["launcher"]);
      if (nextKind !== kind || nextLauncher !== row["launcher"]) {
        upd.run(nextKind, nextLauncher, row["id"]);
        updated++;
      }
    }
    return { updated, removed };
  }

  search(options: SearchOptions): StoredPrompt[] {
    const where: string[] = [];
    const params: unknown[] = [];
    const { fts, like } = splitTerms(options.terms);
    if (fts.length > 0) {
      where.push("p.rowid IN (SELECT rowid FROM prompts_fts WHERE prompts_fts MATCH ?)");
      params.push(fts.map(ftsPhrase).join(" AND "));
    }
    for (const term of like) {
      where.push("p.text LIKE ? ESCAPE '\\'");
      params.push(likePattern(term));
    }
    if (options.via && options.via.length > 0) {
      const marks = options.via.map(() => "?").join(", ");
      where.push(`(p.engine IN (${marks}) OR p.launcher IN (${marks}))`);
      params.push(...options.via, ...options.via);
    }
    if (options.kinds && options.kinds.length > 0) {
      where.push(`p.kind IN (${options.kinds.map(() => "?").join(", ")})`);
      params.push(...options.kinds);
    }
    if (options.cwd) {
      where.push("p.cwd LIKE ? ESCAPE '\\'");
      params.push(likePattern(options.cwd));
    }
    if (options.sinceMs !== undefined) {
      where.push("p.ts >= ?");
      params.push(options.sinceMs);
    }
    if (options.untilMs !== undefined) {
      where.push("p.ts < ?");
      params.push(options.untilMs);
    }
    const sql = `SELECT p.* FROM prompts p ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY p.ts DESC LIMIT ?`;
    params.push(options.limit ?? 20);
    return this.db.prepare(sql).all(...params).map(toStored);
  }

  /** Look up by full id or unique prefix. */
  find(idPrefix: string): StoredPrompt[] {
    return this.db.prepare("SELECT * FROM prompts WHERE id LIKE ? ESCAPE '\\' ORDER BY ts DESC LIMIT 5").all(`${idPrefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`).map(toStored);
  }

  stats(): { engine: string; launcher: string; kind: string; count: number; first: number; last: number }[] {
    return this.db.prepare(
      "SELECT engine, launcher, kind, COUNT(*) AS count, MIN(ts) AS first, MAX(ts) AS last FROM prompts GROUP BY engine, launcher, kind ORDER BY count DESC"
    ).all().map((row) => ({
      engine: String(row["engine"]),
      launcher: String(row["launcher"]),
      kind: String(row["kind"]),
      count: Number(row["count"]),
      first: Number(row["first"]),
      last: Number(row["last"]),
    }));
  }
}

function toStored(row: Record<string, unknown>): StoredPrompt {
  return {
    id: String(row["id"]),
    engine: row["engine"] as Engine,
    launcher: row["launcher"] as Launcher,
    kind: row["kind"] as PromptKind,
    sessionId: String(row["session_id"]),
    cwd: String(row["cwd"]),
    label: row["label"] == null ? undefined : String(row["label"]),
    ts: Number(row["ts"]),
    text: String(row["text"]),
    origin: String(row["origin"]),
  };
}
