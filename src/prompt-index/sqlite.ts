/**
 * Minimal SQLite adapter shared by Bun (bun:sqlite) and Node 22.5+ (node:sqlite).
 * Only positional `?` parameters are used so both engines behave the same.
 */
import { createRequire } from "module";

export interface Statement {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { changes: number };
}

export interface Db {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

const require = createRequire(import.meta.url);

export function openDb(path: string, options: { readonly?: boolean } = {}): Db {
  const readonly = options.readonly === true;
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = readonly ? new Database(path, { readonly: true }) : new Database(path, { create: true });
    return {
      exec: (sql) => { db.exec(sql); },
      prepare: (sql) => {
        const stmt = db.prepare(sql);
        return {
          all: (...params) => stmt.all(...(params as never[])) as Record<string, unknown>[],
          get: (...params) => (stmt.get(...(params as never[])) as Record<string, unknown> | null) ?? undefined,
          run: (...params) => ({ changes: Number(stmt.run(...(params as never[])).changes) }),
        };
      },
      close: () => db.close(),
    };
  }
  let nodeSqlite: unknown;
  try {
    nodeSqlite = require("node:sqlite");
  } catch {
    throw new Error(`Prompt search needs Bun or Node.js 22.5+ (node:sqlite); this is Node.js ${process.versions.node}`);
  }
  const { DatabaseSync } = nodeSqlite as { DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => {
    exec(sql: string): void;
    prepare(sql: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown; run(...p: unknown[]): { changes: number | bigint } };
    close(): void;
  } };
  const db = new DatabaseSync(path, { readOnly: readonly });
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return {
        all: (...params) => stmt.all(...params) as Record<string, unknown>[],
        get: (...params) => (stmt.get(...params) as Record<string, unknown> | undefined) ?? undefined,
        run: (...params) => ({ changes: Number(stmt.run(...params).changes) }),
      };
    },
    close: () => db.close(),
  };
}

/** Run `action` inside a transaction; rolls back on error. */
export function transaction<T>(db: Db, action: () => T): T {
  db.exec("BEGIN");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
