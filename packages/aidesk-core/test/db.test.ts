import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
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
