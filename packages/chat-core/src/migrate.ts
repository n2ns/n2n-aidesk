import { readdir, readFile } from "node:fs/promises";
import { removeClientListener, unwrapDb } from "./locks.js";
import type { ChatDb, ChatDbClient, ChatLogger } from "./types.js";

// The numbered SQL files of one package, applied in name order (0001_…, 0002_…).
export type MigrationSet = { package: string; dir: URL };

export const CORE_MIGRATIONS: MigrationSet = { package: "@n2ns/chat-core", dir: new URL("../migrations/", import.meta.url) };

const LOCK = "n2n-chat:migrate";

type EventfulClient = ChatDbClient & {
  on?(event: string, fn: (...args: any[]) => void): void;
  off?(event: string, fn: (...args: any[]) => void): void;
  removeListener?(event: string, fn: (...args: any[]) => void): void;
};

// Applies the files not yet recorded in n2n_chat_migrations, package after package, each file in its own transaction,
// under an advisory lock so concurrent runs (several processes starting) apply every file once.
export async function migrate(db: ChatDb, sets: readonly MigrationSet[], logger: ChatLogger): Promise<string[]> {
  const applied: string[] = [];
  const client = await unwrapDb(db).connect() as EventfulClient;
  let released = false;
  let locked = false;
  let failed = false;

  const detachAndRelease = (destroy?: boolean | Error) => {
    if (released) return;
    released = true;
    removeClientListener(client, "error", onClientError);
    try {
      client.release(destroy);
    } catch (err) {
      logger.error(err);
    }
  };

  const onClientError = (err: unknown) => {
    failed = true;
    logger.error(err);
    detachAndRelease(err instanceof Error ? err : true);
  };
  client.on?.("error", onClientError);

  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [LOCK]);
    locked = true;
    await client.query(`CREATE TABLE IF NOT EXISTS n2n_chat_migrations (
      package text NOT NULL,
      name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (package, name)
    )`);
    for (const set of sets) {
      const files = (await readdir(set.dir)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
      const { rows } = await client.query<{ name: string }>("SELECT name FROM n2n_chat_migrations WHERE package = $1", [set.package]);
      const done = new Set(rows.map((row) => row.name));
      for (const name of files) {
        if (done.has(name)) continue;
        const sql = await readFile(new URL(name, set.dir), "utf8");
        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query("INSERT INTO n2n_chat_migrations (package, name) VALUES ($1, $2)", [set.package, name]);
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch((rollbackError) => logger.error(rollbackError));
          throw new Error(`Migration ${set.package}/${name} failed`, { cause: err });
        }
        applied.push(`${set.package}/${name}`);
      }
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (!released) {
      if (locked) {
        try {
          const { rows } = await client.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked", [LOCK]);
          detachAndRelease(rows[0]?.unlocked === true ? undefined : true);
        } catch (err) {
          logger.error(err);
          detachAndRelease(err instanceof Error ? err : true);
        }
      } else {
        detachAndRelease(failed ? true : undefined);
      }
    }
  }
  return applied;
}
