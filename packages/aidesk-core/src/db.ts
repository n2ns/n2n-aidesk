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
  // applies missing numbered SQL files (see migrate below); returns the files it applied
  migrate(dirs: readonly URL[]): string[];
  // Defer observers until the outer transaction commits. Rollback discards them.
  afterCommit(fn: () => void): void;
  close(): void;
};

// The core's numbered SQL files. Core files from 0007 have their own ledger so existing custom numbers remain valid.
// PRAGMA user_version records the highest number applied across directories.
export const CORE_MIGRATIONS = new URL("../migrations/", import.meta.url);

function bind(params: SqlParam[]): SQLInputValue[] {
  return params.map((value) => (value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : value));
}

export function openDatabase(path: string): OpenedDatabase {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const sqlite = new DatabaseSync(path, { timeout: 5000 });
  sqlite.exec("PRAGMA journal_mode = WAL");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const statements = new Map<string, StatementSync>();
  let observers: (() => void)[] | undefined;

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
    afterCommit(fn) {
      if (observers) observers.push(fn);
      else queueMicrotask(fn);
    },
    transaction<T>(fn: () => T): T {
      // a transaction inside another one is part of it
      if (observers) return fn();
      sqlite.exec("BEGIN IMMEDIATE");
      observers = [];
      try {
        const result = fn();
        if (result instanceof Promise) throw new Error("A database transaction must not be async");
        sqlite.exec("COMMIT");
        for (const notify of observers) queueMicrotask(notify);
        return result;
      } catch (err) {
        if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
        throw err;
      } finally {
        observers = undefined;
      }
    },
    migrate: (dirs) => migrate(sqlite, dirs),
    close() {
      statements.clear();
      if (sqlite.isOpen) sqlite.close();
    },
  };
}

// Older databases only recorded a high-water mark, including any custom migrations
// whose directories are temporarily absent during this upgrade.
function initializeMigrations(sqlite: DatabaseSync, current: number, hasTable: StatementSync) {
  if (hasTable.get("aidesk_migrations")) return;
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    sqlite.exec("CREATE TABLE aidesk_migrations (number INTEGER PRIMARY KEY, legacy_start INTEGER)");
    if (current > 0) sqlite.prepare("INSERT INTO aidesk_migrations (legacy_start, number) VALUES (1, ?)").run(current);
    sqlite.exec("COMMIT");
  } catch (err) {
    if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
    throw err;
  }
}

const legacyTelegramTables = new Map([
  ["0004_telegram.sql", "chat_telegram_customers"],
  ["0005_telegram_inbound.sql", "chat_telegram_inbound"],
]);

// Each missing file and its record commit together, including channel files added after newer core files.
function migrate(sqlite: DatabaseSync, dirs: readonly URL[]): string[] {
  const files: { number: number; name: string; url: URL; core: boolean }[] = [];
  for (const dir of new Set(dirs.map(String))) {
    for (const name of readdirSync(new URL(dir))) {
      const match = /^(\d+)_.+\.sql$/.exec(name);
      if (!match) continue;
      const number = Number(match[1]);
      files.push({ number, name, url: new URL(name, dir), core: dir === CORE_MIGRATIONS.href && number >= 7 });
    }
  }
  files.sort((a, b) => a.number - b.number || Number(b.core) - Number(a.core));
  for (let i = 1; i < files.length; i++) {
    if (files[i].number === files[i - 1].number && files[i].core === files[i - 1].core) {
      throw new Error(`Two migrations use the number ${files[i].number}: ${files[i - 1].name} and ${files[i].name}`);
    }
  }
  const current = Number((sqlite.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  const hasTable = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  initializeMigrations(sqlite, current, hasTable);
  const recorded = sqlite.prepare("SELECT legacy_start FROM aidesk_migrations WHERE ? BETWEEN coalesce(legacy_start, number) AND number");
  const mark = sqlite.prepare("INSERT INTO aidesk_migrations (number) VALUES (?)");
  const applied: string[] = [];
  for (const file of files) {
    // Migration 0007 creates the core ledger. A legacy high-water mark only covers
    // custom files at these numbers, even if their directories are currently absent.
    const entry = file.core
      ? hasTable.get("aidesk_core_migrations") && sqlite.prepare("SELECT 1 FROM aidesk_core_migrations WHERE number = ?").get(file.number)
      : recorded.get(file.number);
    const table = entry?.legacy_start != null ? legacyTelegramTables.get(file.name) : undefined;
    if (entry && (!table || hasTable.get(table))) continue;
    const sql = readFileSync(file.url, "utf8");
    // A custom migration may share even the filename of a historical Telegram migration.
    if (table && !sql.includes(`CREATE TABLE ${table} (`)) continue;
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(sql);
      if (file.core) sqlite.prepare("INSERT INTO aidesk_core_migrations (number) VALUES (?)").run(file.number);
      else if (!entry) mark.run(file.number);
      if (file.number > current) sqlite.exec(`PRAGMA user_version = ${file.number}`);
      sqlite.exec("COMMIT");
    } catch (err) {
      if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
      throw new Error(`Migration ${file.name} failed`, { cause: err });
    }
    applied.push(file.name);
  }
  return applied;
}
