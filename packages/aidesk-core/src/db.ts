import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

// A value bound to a statement parameter: booleans are stored as 1 and 0, undefined as NULL.
export type SqlParam = SQLInputValue | boolean | undefined;

// The SQLite database of one Chat (node:sqlite, one file, WAL mode). Every call runs one statement in its own
// transaction; transaction() runs several statements as one. Both are synchronous, so nothing else runs in between
// and no transaction stays open while the model or a channel is awaited.
export interface ChatDatabase {
  all<R = Record<string, any>>(sql: string, ...params: SqlParam[]): R[];
  get<R = Record<string, any>>(sql: string, ...params: SqlParam[]): R | undefined;
  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid: number };
  // fn must not be async: the transaction commits when it returns and rolls back when it throws
  transaction<T>(fn: () => T): T;
}

export type OpenedDatabase = ChatDatabase & {
  // applies the numbered SQL files newer than PRAGMA user_version (see migrate below); returns the files it applied
  migrate(dirs: readonly URL[]): string[];
  close(): void;
};

// The core's numbered SQL files. All migration directories share one numbering (the files of aidesk-telegram continue
// after the core's), and PRAGMA user_version records the number of the last file applied.
export const CORE_MIGRATIONS = new URL("../migrations/", import.meta.url);

function bind(params: SqlParam[]): SQLInputValue[] {
  return params.map((value) => (value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : value));
}

export function openDatabase(path: string): OpenedDatabase {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA journal_mode = WAL");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec("PRAGMA busy_timeout = 5000");
  const statements = new Map<string, StatementSync>();
  let depth = 0;

  const prepare = (sql: string) => {
    let statement = statements.get(sql);
    if (!statement) {
      statement = sqlite.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };

  return {
    all: <R>(sql: string, ...params: SqlParam[]) => prepare(sql).all(...bind(params)) as R[],
    get: <R>(sql: string, ...params: SqlParam[]) => prepare(sql).get(...bind(params)) as R | undefined,
    run(sql: string, ...params: SqlParam[]) {
      const result = prepare(sql).run(...bind(params));
      return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
    },
    transaction<T>(fn: () => T): T {
      // a transaction inside another one is part of it
      if (depth > 0) return fn();
      sqlite.exec("BEGIN IMMEDIATE");
      depth++;
      try {
        const result = fn();
        if (result instanceof Promise) throw new Error("A database transaction must not be async");
        sqlite.exec("COMMIT");
        return result;
      } catch (err) {
        if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
        throw err;
      } finally {
        depth--;
      }
    },
    migrate: (dirs) => migrate(sqlite, dirs),
    close() {
      statements.clear();
      if (sqlite.isOpen) sqlite.close();
    },
  };
}

// Applies the numbered SQL files (NNNN_name.sql) of the given directories that are newer than PRAGMA user_version,
// in number order, each in its own transaction together with the new user_version.
function migrate(sqlite: DatabaseSync, dirs: readonly URL[]): string[] {
  const files: { number: number; name: string; url: URL }[] = [];
  for (const dir of new Set(dirs.map(String))) {
    for (const name of readdirSync(new URL(dir))) {
      const match = /^(\d+)_.+\.sql$/.exec(name);
      if (match) files.push({ number: Number(match[1]), name, url: new URL(name, dir) });
    }
  }
  files.sort((a, b) => a.number - b.number);
  for (let i = 1; i < files.length; i++) {
    if (files[i].number === files[i - 1].number) {
      throw new Error(`Two migrations use the number ${files[i].number}: ${files[i - 1].name} and ${files[i].name}`);
    }
  }
  const current = Number((sqlite.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  const applied: string[] = [];
  for (const file of files) {
    if (file.number <= current) continue;
    const sql = readFileSync(file.url, "utf8");
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(sql);
      sqlite.exec(`PRAGMA user_version = ${file.number}`);
      sqlite.exec("COMMIT");
    } catch (err) {
      if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
      throw new Error(`Migration ${file.name} failed`, { cause: err });
    }
    applied.push(file.name);
  }
  return applied;
}
