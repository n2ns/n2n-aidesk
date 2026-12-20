import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { openDatabase } from "../dist/db.js";

test("migrations of several directories apply in one numbering, newer than user_version, and a failing file rolls back", () => {
  const dir = mkdtempSync(join(tmpdir(), "n2n-aidesk-test-"));
  try {
    const core = join(dir, "core");
    const channel = join(dir, "channel");
    mkdirSync(core);
    mkdirSync(channel);
    writeFileSync(join(core, "0001_a.sql"), "CREATE TABLE runs (name TEXT); INSERT INTO runs VALUES ('0001');");
    writeFileSync(join(channel, "0002_b.sql"), "INSERT INTO runs VALUES ('0002');");
    const dirs = [pathToFileURL(core + "/"), pathToFileURL(channel + "/")];
    const path = join(dir, "chat.db");

    const db = openDatabase(path);
    assert.deepEqual(db.migrate(dirs), ["0001_a.sql", "0002_b.sql"]);
    assert.deepEqual(db.migrate(dirs), [], "applied files are not applied again");

    writeFileSync(join(core, "0003_c.sql"), "INSERT INTO runs VALUES ('0003');");
    writeFileSync(join(channel, "0004_fail.sql"), "CREATE TABLE half (id INTEGER); THIS IS INVALID SQL;");
    assert.throws(() => db.migrate(dirs), /Migration 0004_fail\.sql failed/);
    assert.deepEqual(db.all<{ name: string }>("SELECT name FROM runs ORDER BY name").map((r) => r.name), ["0001", "0002", "0003"]);
    assert.equal(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version, 3);
    assert.equal(db.get("SELECT 1 FROM sqlite_master WHERE name = 'half'"), undefined, "the failed file is rolled back");
    assert.equal(db.get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode, "wal");

    writeFileSync(join(channel, "0003_dup.sql"), "SELECT 1;");
    assert.throws(() => db.migrate(dirs), /Two migrations use the number 3/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a transaction rolls back every statement when it throws and refuses async work", () => {
  const dir = mkdtempSync(join(tmpdir(), "n2n-aidesk-test-"));
  try {
    const db = openDatabase(join(dir, "chat.db"));
    db.run("CREATE TABLE t (n INTEGER)");
    assert.throws(() => db.transaction(() => {
      db.run("INSERT INTO t VALUES (1)");
      throw new Error("stop");
    }), /stop/);
    assert.throws(() => db.transaction(() => Promise.resolve(db.run("INSERT INTO t VALUES (2)"))), /must not be async/);
    assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM t")!.n, 0);
    db.transaction(() => db.run("INSERT INTO t VALUES (3)"));
    assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM t")!.n, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a core-only database can add Telegram later without replaying existing migrations", () => {
  const core = new URL("../migrations/", import.meta.url);
  const telegram = new URL("../../aidesk-telegram/migrations/", import.meta.url);
  const db = openDatabase(":memory:");
  try {
    db.migrate([core]);
    assert.deepEqual(db.migrate([core, telegram]), ["0004_telegram.sql", "0005_telegram_inbound.sql"]);
    assert.equal(db.get("PRAGMA user_version")!.user_version, 11);
    assert.deepEqual(db.migrate([core, telegram]), []);
  } finally {
    db.close();
  }
});

test("upgrading legacy sessions and events installs the new schema once even with a custom high-water mark", () => {
  const core = new URL("../migrations/", import.meta.url);
  const telegram = new URL("../../aidesk-telegram/migrations/", import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), "aidesk-legacy-"));
  try {
    for (const name of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0006_site_events.sql"]) {
      copyFileSync(new URL(name, core), join(dir, name));
    }
    const old = pathToFileURL(dir + "/");
    mkdirSync(join(dir, "custom"));
    writeFileSync(join(dir, "custom/0007_custom.sql"), "CREATE TABLE old_orders (id INTEGER);");
    const custom = pathToFileURL(join(dir, "custom") + "/");
    for (const installed of [true, false]) {
      const db = openDatabase(":memory:");
      try {
        db.migrate(installed ? [old, telegram] : [old, custom]);
        db.run("INSERT INTO chat_sessions (id, channel, locale) VALUES ('a', 'web', 'en')");
        db.run("INSERT INTO chat_site_events (type, payload, attempts) VALUES ('session_started', ?, 2)", JSON.stringify({ sessionId: "a" }));
        db.run("DROP TABLE aidesk_migrations");
        if (!installed) db.run("PRAGMA user_version = 10");
        assert.deepEqual(db.migrate(installed ? [core] : [core, custom]), ["0007_tool_results.sql", "0008_site_events_session.sql", "0009_session_idle.sql", "0010_pending_summary.sql", "0011_summary_progress.sql"]);
        assert.equal(db.get("SELECT idle_minutes FROM chat_sessions WHERE id = 'a'")?.idle_minutes, null);
        assert.equal(db.get("SELECT attempts FROM chat_site_events WHERE status = 'pending'")?.attempts, 2);
        assert.deepEqual(db.migrate([core, telegram]), installed ? [] : ["0004_telegram.sql", "0005_telegram_inbound.sql"]);
        assert.equal(db.get("PRAGMA user_version")!.user_version, 11);
        assert.deepEqual(db.migrate([core, telegram]), []);
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a legacy custom migration stays applied when its directory is temporarily absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "aidesk-migrations-"));
  const db = openDatabase(":memory:");
  try {
    const core = new URL("../migrations/", import.meta.url);
    const custom = pathToFileURL(dir + "/");
    writeFileSync(join(dir, "0007_custom.sql"), "CREATE TABLE custom_history (id INTEGER);");
    db.migrate([core, custom]);
    db.run("DROP TABLE aidesk_migrations");
    db.migrate([core]);
    assert.deepEqual(db.migrate([core, custom]), []);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const sameNames of [false, true]) {
  test(`legacy custom migrations 4 and 5 are not replayed when Telegram tables are absent (same filenames: ${sameNames})`, () => {
    const dir = mkdtempSync(join(tmpdir(), "aidesk-migrations-"));
    const db = openDatabase(":memory:");
    try {
      const core = new URL("../migrations/", import.meta.url);
      const custom = pathToFileURL(dir + "/");
      writeFileSync(join(dir, sameNames ? "0004_telegram.sql" : "0004_custom.sql"), "CREATE TABLE custom_orders (id INTEGER);");
      writeFileSync(join(dir, sameNames ? "0005_telegram_inbound.sql" : "0005_custom.sql"), "CREATE TABLE custom_returns (id INTEGER);");
      db.migrate([core, custom]);
      db.run("DROP TABLE aidesk_migrations");
      assert.deepEqual(db.migrate([core]), []);
      assert.deepEqual(db.migrate([core, custom]), []);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
