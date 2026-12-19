import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pg from "pg";
import { createLiveEvents, type LiveEvent } from "../dist/events.js";

const dbUrl = process.env.CHAT_CORE_TEST_DATABASE_URL;
const quiet = { error: () => {}, warn: () => {} };

test("H5: LISTEN failure releases client with destroy and unlisten during LISTEN does not leak a listener", async () => {
  const released: unknown[] = [];
  const fakePool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => Object.assign(new EventEmitter(), {
      query: async (text: string) => {
        if (text.startsWith("LISTEN")) throw new Error("LISTEN failed");
        return { rows: [], rowCount: 0 };
      },
      release: (destroy?: unknown) => { released.push(destroy); },
    }),
  };
  const live = createLiveEvents(fakePool as any, quiet);
  await live.listen();
  await live.unlisten();
  assert.equal(released.length, 1, "failed LISTEN client must be released");
  assert.ok(released[0], "failed LISTEN client must be destroyed with release(true)");

  // unlisten() while LISTEN query is still in flight
  const listenGate = Promise.withResolvers<void>();
  const raceReleased: unknown[] = [];
  const raceClient = Object.assign(new EventEmitter(), {
    query: async (text: string) => {
      if (text.startsWith("LISTEN")) await listenGate.promise;
      return { rows: [], rowCount: 0 };
    },
    release: (destroy?: unknown) => { raceReleased.push(destroy); },
  });
  const racePool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => raceClient };
  const live2 = createLiveEvents(racePool as any, quiet);
  const listenPromise = live2.listen();
  await new Promise((r) => setTimeout(r, 20));
  await live2.unlisten();
  listenGate.resolve();
  await listenPromise;
  assert.equal(raceReleased.length, 1, "in-flight LISTEN client must be released when unlisten() ran concurrently");
});

test("H5: LISTEN end/error reconnects, skips ownEchoes while disconnected, and catches up missed messages per subscriber", { skip: !dbUrl }, async () => {
  const schema = `ev_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  try {
    for (const file of ["0001_core.sql", "0002_forward_rejected.sql", "0003_deliveries.sql", "0004_web_streams.sql"]) {
      await pool.query(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
    }
    const sessionId = randomUUID();
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread) VALUES ($1, 'web', 'en', 'human', 't1')",
      [sessionId],
    );
    const { rows: [m1] } = await pool.query<{ id: string }>(
      "INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'agent', 'before drop') RETURNING id::text",
      [sessionId],
    );
    // Intercept connect() so we can force a clean 'end' disconnect on the LISTEN client
    const clients: any[] = [];
    const wrappedPool = {
      query: (text: string, values?: unknown[]) => pool.query(text, values),
      connect: async () => {
        const c = await pool.connect();
        clients.push(c);
        return c;
      },
    };
    const live = createLiveEvents(wrappedPool as any, quiet);
    const seen: LiveEvent[] = [];
    let lastId = Number(m1.id);
    const unsub = (live.subscribe as any)(sessionId, (e: LiveEvent) => {
      seen.push(e);
      if (e.type === "message") lastId = Math.max(lastId, e.id);
    }, () => lastId);

    await live.listen();
    assert.equal(clients.length, 1);

    // Simulate clean 'end' without 'error' on the LISTEN client
    clients[0].emit("end");

    // While disconnected, publish a mode event locally: must NOT pollute ownEchoes
    live.publish(sessionId, { type: "mode", mode: "human" });
    seen.length = 0;

    // Meanwhile another process writes a new agent reply and flips mode to ai while disconnected
    const { rows: [m2] } = await pool.query<{ id: string }>(
      "INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'agent', 'missed during drop') RETURNING id::text",
      [sessionId],
    );
    await pool.query("UPDATE chat_sessions SET mode = 'ai' WHERE id = $1", [sessionId]);

    // Wait for reconnect + catch-up (reconnecting happens ~1s after disconnect)
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !seen.some((e) => e.type === "message" && e.id === Number(m2.id))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(clients.length >= 2, "LISTEN client must reconnect after 'end'");
    assert.ok(
      seen.some((e) => e.type === "message" && e.id === Number(m2.id) && e.content === "missed during drop"),
      `missed message must be caught up after reconnect, saw: ${JSON.stringify(seen)}`,
    );

    // After reconnect, another process notifying mode must NOT be swallowed by stale ownEchoes
    seen.length = 0;
    await pool.query("UPDATE chat_sessions SET mode = 'human' WHERE id = $1", [sessionId]);
    await pool.query("SELECT pg_notify('n2n_chat', $1)", [`${sessionId}:mode`]);
    const modeDeadline = Date.now() + 2_000;
    while (Date.now() < modeDeadline && !seen.some((e) => e.type === "mode" && e.mode === "human")) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(
      seen.some((e) => e.type === "mode" && e.mode === "human"),
      "other process mode NOTIFY must not be swallowed by stale ownEchoes",
    );
    unsub();
    await live.unlisten();
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("review-fix 1 & 2: disconnect right as LISTEN resolves still reconnects, and disconnect during unlisten does not double-release or strip pool listeners", async () => {
  // Finding 1: client emits 'end' while LISTEN query is resolving -> must still schedule reconnect
  let connectCount = 0;
  const firstClient = Object.assign(new EventEmitter(), {
    query: async (text: string) => {
      if (text.startsWith("LISTEN")) {
        // Emit 'end' right as LISTEN finishes before connect() assigns client = next
        firstClient.emit("end");
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  });
  const secondClient = Object.assign(new EventEmitter(), {
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => {},
  });
  const pool1 = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => (++connectCount === 1 ? firstClient : secondClient),
  };
  const live1 = createLiveEvents(pool1 as any, quiet);
  await live1.listen();
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline && connectCount < 2) await new Promise((r) => setTimeout(r, 40));
  assert.ok(connectCount >= 2, `must schedule reconnect when client disconnects right as LISTEN resolves (connectCount=${connectCount})`);
  await live1.unlisten();

  // Finding 2: disconnect during UNLISTEN must not double-release, and clean unlisten must preserve pool's own 'end' listener
  let releaseCalls = 0;
  let unlistenReject!: (e: Error) => void;
  const c2 = Object.assign(new EventEmitter(), {
    query: async (text: string) => {
      if (text.startsWith("UNLISTEN")) {
        return new Promise((_res, rej) => { unlistenReject = rej; });
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {
      releaseCalls++;
      if (releaseCalls > 1) throw new Error("Release called on client which has already been released to the pool.");
    },
  });
  const pool2 = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => c2 };
  const live2 = createLiveEvents(pool2 as any, quiet);
  await live2.listen();
  const unlistenPromise = live2.unlisten();
  await new Promise((r) => setTimeout(r, 10));
  c2.emit("error", new Error("drop during UNLISTEN"));
  unlistenReject(new Error("connection terminated"));
  await unlistenPromise;
  assert.equal(releaseCalls, 1, "unlisten must not release the same client twice");

  // Clean unlisten preserves external 'end' listener (e.g. pg-pool's maxLifetimeSeconds listener)
  const poolEndListener = () => {};
  const c3 = Object.assign(new EventEmitter(), {
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => {},
  });
  c3.on("end", poolEndListener);
  const live3 = createLiveEvents({ query: async () => ({ rows: [], rowCount: 0 }), connect: async () => c3 } as any, quiet);
  await live3.listen();
  await live3.unlisten();
  assert.equal(c3.listeners("end").includes(poolEndListener), true, "unlisten must not strip pg-pool's own 'end' listener");
});

test("review-fix 3: reconnect catchUp buffers live NOTIFY so a newer message cannot cause an older missed message to be skipped", async () => {
  const sessionId = randomUUID();
  const c1 = Object.assign(new EventEmitter(), { query: async () => ({ rows: [], rowCount: 0 }), release: () => {} });
  const c2 = Object.assign(new EventEmitter(), { query: async () => ({ rows: [], rowCount: 0 }), release: () => {} });
  let connects = 0;
  const catchUpQueryStarted = Promise.withResolvers<void>();
  const releaseCatchUp = Promise.withResolvers<void>();
  const fakePool = {
    query: async (text: string, values?: unknown[]) => {
      if (text.includes("AND id > $2")) {
        catchUpQueryStarted.resolve();
        await releaseCatchUp.promise;
        return { rows: [{ id: "11", content: "missed-11" }, { id: "12", content: "live-12" }], rowCount: 2 };
      }
      if (text.includes("WHERE id = $1 AND session_id = $2")) {
        return { rows: [{ id: String(values?.[0]), content: "live-12" }], rowCount: 1 };
      }
      if (text.includes("SELECT mode FROM chat_sessions")) {
        return { rows: [{ mode: "human" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    connect: async () => (++connects === 1 ? c1 : c2),
  };
  const live = createLiveEvents(fakePool as any, quiet);
  let lastSeen = 10;
  const received: number[] = [];
  live.subscribe(sessionId, (e) => {
    if (e.type === "message") {
      if (e.id <= lastSeen) return; // same monotonic dedup as routes.ts
      lastSeen = e.id;
      received.push(e.id);
    }
  }, () => lastSeen);

  await live.listen();
  c1.emit("end");
  await catchUpQueryStarted.promise;
  // While catchUp() is still reading message 11 from DB, live NOTIFY for message 12 arrives on c2!
  c2.emit("notification", { channel: "n2n_chat", payload: `${sessionId}:12` });
  await new Promise((r) => setTimeout(r, 30));
  releaseCatchUp.resolve();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(received, [11, 12], `catchUp must deliver 11 before live 12, got: ${JSON.stringify(received)}`);
  await live.unlisten();
});
