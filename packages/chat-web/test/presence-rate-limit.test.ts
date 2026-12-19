import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pg from "pg";
import { closeHumanMode, handoff, recordAgentReply } from "./runtime-fixture.ts";
import { agentReplied, returnIdle, startPresence, stopPresence, streamClosed, streamOpened, watch } from "./runtime-fixture.ts";
import { bumpSessionEpoch, runSerially, sessionEpoch } from "./runtime-fixture.ts";
import { admitChatRequest } from "./runtime-fixture.ts";
import { nextDayBoundary, type ChatRateOptions, type ChatRateRejection } from "@n2ns/chat-core/rate-limit";
import { runAiTurn } from "./runtime-fixture.ts";
import { useFixture } from "./runtime-fixture.ts";
import type { ChatRuntime } from "./runtime-fixture.ts";
import type { ChatRedis, HandoffPlugin, RateLimitOptions, RateLimitRejection, TurnPlugin } from "@n2ns/chat-core/types";

// Compile-time check that rate-limit.ts aliases RateLimitRejection and RateLimitOptions from types.ts.
const _checkRejection: ChatRateRejection = { window: "minute", retryAfter: 1 } satisfies RateLimitRejection;
const _checkRejectionRev: RateLimitRejection = _checkRejection;
const _checkOptions: ChatRateOptions = { prefix: "p:", timezoneOffsetMs: 0 } satisfies RateLimitOptions;
const _checkOptionsRev: RateLimitOptions = _checkOptions;
void _checkRejectionRev;
void _checkOptionsRev;

function makePresenceRuntime(opts: {
  sessions: Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null; human_since?: string | null }>;
  post: (thread: string, text: string) => Promise<void>;
  idleIds?: () => string[];
  settings?: () => Promise<{ ipDaily: number; sessionDaily: number; messageMinute: number; handoffMinute: number; idleMinutes: number }>;
  beforeAwayUpdate?: (sql: string, values: unknown[]) => Promise<void> | void;
}): ChatRuntime {
  const { sessions, post, idleIds, settings, beforeAwayUpdate } = opts;
  const matchesHumanSince = (sql: string, values: unknown[], humanSince: string | null) => {
    if (sql.includes("human_since = $2")) return humanSince !== null && humanSince === values[1];
    if (sql.includes("human_since IS NULL")) return humanSince === null;
    return true;
  };
  return {
    db: {
      async query(sql: string, values: unknown[] = []) {
        if (sql.includes("SELECT id FROM chat_sessions")) {
          const rows = [...sessions.entries()]
            .filter(([, s]) => s.mode === "human" && s.away_notice === null)
            .map(([id]) => ({ id }));
          return { rows, rowCount: rows.length };
        }
        if (sql.includes("UPDATE chat_sessions SET mode = 'ai'")) {
          const ids = idleIds ? idleIds() : [];
          const rows: Array<{ id: string; thread: string | null; channel: string }> = [];
          for (const id of ids) {
            const s = sessions.get(id);
            if (s && s.mode === "human") {
              s.mode = "ai";
              s.away_notice = null;
              s.human_since = null;
              rows.push({ id, thread: s.handoff_thread, channel: "web" });
            }
          }
          return { rows, rowCount: rows.length };
        }
        if (sql.includes("SELECT handoff_thread AS thread")) {
          const id = String(values[0]);
          const s = sessions.get(id);
          if (!s || s.mode !== "human") return { rows: [], rowCount: 0 };
          const humanSince = s.human_since === undefined ? "2026-01-01 00:00:00.000000+00" : s.human_since;
          const matches =
            matchesHumanSince(sql, values, humanSince) && (
              (sql.includes("away_notice IS NULL") && s.away_notice === null) ||
              (sql.includes("away_notice IS NOT NULL") && s.away_notice !== null) ||
              (sql.includes("away_notice = 'left'") && s.away_notice === "left")
            );
          return matches ? { rows: [{ thread: s.handoff_thread, human_since: humanSince }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes("UPDATE chat_sessions SET away_notice =")) {
          if (beforeAwayUpdate) await beforeAwayUpdate(sql, values);
          const id = String(values[0]);
          const s = sessions.get(id);
          if (!s || s.mode !== "human") return { rows: [], rowCount: 0 };
          const humanSince = s.human_since === undefined ? "2026-01-01 00:00:00.000000+00" : s.human_since;
          const matches =
            matchesHumanSince(sql, values, humanSince) && (
              (sql.includes("away_notice IS NULL") && s.away_notice === null) ||
              (sql.includes("away_notice IS NOT NULL") && s.away_notice !== null) ||
              (sql.includes("away_notice = 'left'") && s.away_notice === "left")
            );
          if (!matches) return { rows: [], rowCount: 0 };
          if (sql.includes("SET away_notice = 'left'")) s.away_notice = "left";
          else if (sql.includes("SET away_notice = 'hinted'")) s.away_notice = "hinted";
          else if (sql.includes("SET away_notice = NULL")) s.away_notice = null;
          return { rows: [{ thread: s.handoff_thread }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    },
    redis: { isReady: false, withCommandOptions: () => ({ eval: async () => [0, 0] }) },
    llm: {
      model: "none",
      stream: async () => (async function* () {})(),
      json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
    },
    turn: {
      settings: settings ?? (async () => ({ ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 })),
    } as unknown as TurnPlugin,
    handoff: {
      staff: {
        presence: {
          left: "Customer left.",
          back: "Customer returned.",
          notThere: "Customer offline.",
          idle: (m: number) => `Idle ${m}m.`,
        },
      },
    } as unknown as HandoffPlugin,
    channel: {
      maxTitleLength: 80,
      openThread: async () => "t1",
      renameThread: async () => {},
      post,
      postLocation: async () => {},
    },
  } as ChatRuntime;
}

test("failed offline notice does not set away_notice early and retries on the next sweep without duplicates", async (t) => {
  const sessionId = "sess-retry-left";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sessionId, { mode: "human", away_notice: null, handoff_thread: "thread-1" }],
  ]);
  const posted: Array<{ thread: string; text: string }> = [];
  let failPost = true;
  const errors: unknown[] = [];

  useFixture(makePresenceRuntime({
    sessions,
    post: async (thread, text) => {
      if (failPost) {
        failPost = false;
        throw new Error("Simulated channel outage");
      }
      posted.push({ thread, text });
    },
  }));

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({ error: (e) => errors.push(e) });

    // First 60s timer triggers the "left" notice; channel.post fails.
    t.mock.timers.tick(60_000);
    await flushAsync();
    assert.equal(posted.length, 0);
    assert.equal(sessions.get(sessionId)?.away_notice, null, "away_notice must remain NULL when post fails");
    assert.equal(errors.length, 1);

    // Next sweep (returnIdle) retries the failed offline notice and marks away_notice = 'left' after posting.
    await returnIdle();
    assert.deepEqual(posted, [{ thread: "thread-1", text: "Customer left." }]);
    assert.equal(sessions.get(sessionId)?.away_notice, "left");

    // Subsequent sweeps must not send duplicate offline notices.
    await returnIdle();
    assert.equal(posted.length, 1);

    // Failed agentReplied ("hinted") leaves away_notice as 'left' so the next reply can retry, then succeeds once.
    failPost = true;
    await agentReplied(sessionId);
    assert.equal(sessions.get(sessionId)?.away_notice, "left");
    assert.equal(posted.length, 1);

    await agentReplied(sessionId);
    assert.equal(sessions.get(sessionId)?.away_notice, "hinted");
    assert.deepEqual(posted.at(-1), { thread: "thread-1", text: "Customer offline." });

    await agentReplied(sessionId);
    assert.equal(posted.length, 2);
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});

test("stopPresence awaits in-flight notice and idle sweep posts", async () => {
  const sNotice = "sess-inflight-notice";
  const sIdle = "sess-inflight-idle";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sNotice, { mode: "human", away_notice: "left", handoff_thread: "thread-notice" }],
    [sIdle, { mode: "human", away_notice: null, handoff_thread: "thread-idle" }],
  ]);

  let releaseNoticePost!: () => void;
  let noticePostStarted!: () => void;
  const noticeStarted = new Promise<void>((r) => { noticePostStarted = r; });
  const noticeGate = new Promise<void>((r) => { releaseNoticePost = r; });

  let releaseIdlePost!: () => void;
  let idlePostStarted!: () => void;
  const idleStarted = new Promise<void>((r) => { idlePostStarted = r; });
  const idleGate = new Promise<void>((r) => { releaseIdlePost = r; });

  let noticeCompleted = false;
  let idleCompleted = false;

  useFixture(makePresenceRuntime({
    sessions,
    idleIds: () => [sIdle],
    post: async (thread) => {
      if (thread === "thread-notice") {
        noticePostStarted();
        await noticeGate;
        noticeCompleted = true;
      } else if (thread === "thread-idle") {
        idlePostStarted();
        await idleGate;
        idleCompleted = true;
      }
    },
  }));

  try {
    // Start an in-flight notice via streamOpened ("back") and an in-flight idle sweep.
    streamOpened(sNotice);
    const idleRun = returnIdle();
    await Promise.all([noticeStarted, idleStarted]);

    let stopResolved = false;
    const stopping = Promise.resolve(stopPresence()).then(() => { stopResolved = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopResolved, false, "stopPresence must wait for in-flight posts");
    assert.equal(noticeCompleted, false);
    assert.equal(idleCompleted, false);

    releaseNoticePost();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopResolved, false, "stopPresence must wait until all in-flight posts complete");
    assert.equal(noticeCompleted, true);
    assert.equal(idleCompleted, false);

    releaseIdlePost();
    await Promise.all([stopping, idleRun]);
    assert.equal(stopResolved, true);
    assert.equal(idleCompleted, true);
    assert.equal(sessions.get(sNotice)?.away_notice, null);
  } finally {
    await stopPresence();
  }
});

test("admitChatRequest enforces minute and daily limits in-process while Redis fails, without touching fallback when Redis succeeds", async () => {
  const limits = { ipDaily: 3, sessionDaily: 2, messageMinute: 2, handoffMinute: 1 };
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  const brokenRedis: ChatRedis = {
    isReady: false,
    withCommandOptions: () => ({ eval: async () => { throw new Error("down"); } }),
  };
  const throwingRedis: ChatRedis = {
    isReady: true,
    withCommandOptions: () => ({ eval: async () => { throw new Error("timeout"); } }),
  };
  const healthyRedis: ChatRedis = {
    isReady: true,
    withCommandOptions: () => ({ eval: async () => [0, 0] }),
  };

  const t0 = 1_750_000_000_000;

  // 1. Healthy Redis must not increment fallback counters.
  const pHealthy = `test-healthy-${randomUUID()}:`;
  const optsHealthy: ChatRateOptions = { prefix: pHealthy, timezoneOffsetMs: 0 };
  assert.equal(await admitChatRequest({ ip: "198.51.100.1", session: "s1", action: "message", countDaily: true }, limits, optsHealthy, warn, healthyRedis, t0), null);
  assert.equal(await admitChatRequest({ ip: "198.51.100.1", session: "s1", action: "message", countDaily: true }, limits, optsHealthy, warn, healthyRedis, t0 + 100), null);
  // Now Redis fails; fallback starts fresh and allows messageMinute (2) requests before rejecting the 3rd.
  assert.equal(await admitChatRequest({ ip: "198.51.100.1", session: "s1", action: "message", countDaily: false }, limits, optsHealthy, warn, throwingRedis, t0 + 200), null);
  assert.equal(await admitChatRequest({ ip: "198.51.100.1", session: "s1", action: "message", countDaily: false }, limits, optsHealthy, warn, throwingRedis, t0 + 300), null);
  const minuteRejected = await admitChatRequest({ ip: "198.51.100.1", session: "s1", action: "message", countDaily: false }, limits, optsHealthy, warn, throwingRedis, t0 + 400);
  assert.ok(minuteRejected !== null, "fallback must reject over minute limit");
  assert.equal(minuteRejected.window, "minute");
  assert.ok(minuteRejected.retryAfter >= 1 && minuteRejected.retryAfter <= 60);

  // Advancing past the minute window allows requests again.
  assert.equal(await admitChatRequest({ ip: "198.51.100.1", session: "s1", action: "message", countDaily: false }, limits, optsHealthy, warn, throwingRedis, t0 + 61_000), null);

  // 2. Daily session and IP limits hold across minute windows during Redis outage and reset after midnight.
  const pDaily = `test-daily-${randomUUID()}:`;
  const optsDaily: ChatRateOptions = { prefix: pDaily, timezoneOffsetMs: 0 };
  assert.equal(await admitChatRequest({ ip: "198.51.100.2", session: "sess-a", action: "message", countDaily: true }, limits, optsDaily, warn, brokenRedis, t0), null);
  assert.equal(await admitChatRequest({ ip: "198.51.100.2", session: "sess-a", action: "message", countDaily: true }, limits, optsDaily, warn, brokenRedis, t0 + 70_000), null);
  const sessDayRejected = await admitChatRequest({ ip: "198.51.100.2", session: "sess-a", action: "message", countDaily: true }, limits, optsDaily, warn, brokenRedis, t0 + 140_000);
  assert.ok(sessDayRejected !== null);
  assert.equal(sessDayRejected.window, "day");
  assert.ok(sessDayRejected.retryAfter >= 1);

  // Different session on same IP hits ipDaily (3 total: 2 from sess-a + 1 from sess-b).
  assert.equal(await admitChatRequest({ ip: "198.51.100.2", session: "sess-b", action: "message", countDaily: true }, limits, optsDaily, warn, brokenRedis, t0 + 210_000), null);
  const ipDayRejected = await admitChatRequest({ ip: "198.51.100.2", session: "sess-b", action: "message", countDaily: true }, limits, optsDaily, warn, brokenRedis, t0 + 280_000);
  assert.ok(ipDayRejected !== null);
  assert.equal(ipDayRejected.window, "day");

  // Past midnight resets daily counters.
  const afterMidnight = nextDayBoundary(t0, 0) + 1_000;
  assert.equal(await admitChatRequest({ ip: "198.51.100.2", session: "sess-a", action: "message", countDaily: true }, limits, optsDaily, warn, brokenRedis, afterMidnight), null);

  // 3. Handoff minute limit works during outage.
  const pHandoff = `test-handoff-${randomUUID()}:`;
  const optsHandoff: ChatRateOptions = { prefix: pHandoff, timezoneOffsetMs: 0 };
  assert.equal(await admitChatRequest({ ip: "198.51.100.3", session: "sess-h", action: "handoff", countDaily: false }, limits, optsHandoff, warn, brokenRedis, t0), null);
  const handoffRejected = await admitChatRequest({ ip: "198.51.100.3", session: "sess-h", action: "handoff", countDaily: false }, limits, optsHandoff, warn, brokenRedis, t0 + 1_000);
  assert.ok(handoffRejected !== null);
  assert.equal(handoffRejected.window, "minute");
  assert.ok(warnings.length >= 1);
});

// whether recordAgentReply reopened the session
const reopenedOf = (saved: Awaited<ReturnType<typeof recordAgentReply>>) => Boolean(saved && "reopened" in saved && saved.reopened);

// lets queued async work (queries, locks, notices) run; setImmediate is not faked by the mock timers
async function flushAsync() {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
}

const dbUrl = process.env.CHAT_CORE_TEST_DATABASE_URL;

test("offline notice retry persists away_notice only after post succeeds in PostgreSQL", { skip: !dbUrl }, async (t) => {
  const schema = `presence_test_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const migrationSql = readFileSync(new URL("../../chat-core/migrations/0001_core.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0002_forward_rejected.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0003_deliveries.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0004_web_streams.sql", import.meta.url), "utf8");
  const sessionId = randomUUID();
  const posted: Array<{ thread: string; text: string }> = [];
  let failPost = true;

  try {
    await pool.query(migrationSql);
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'pg-thread-1', now())",
      [sessionId],
    );

    useFixture({
      db: pool,
      redis: { isReady: false, withCommandOptions: () => ({ eval: async () => [0, 0] }) },
      llm: {
        model: "none",
        stream: async () => (async function* () {})(),
        json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
      },
      turn: {
        settings: async () => ({ ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }),
      } as unknown as TurnPlugin,
      handoff: {
        staff: {
          presence: {
            left: "Customer left.",
            back: "Customer returned.",
            notThere: "Customer offline.",
            idle: (m: number) => `Idle ${m}m.`,
          },
        },
      } as unknown as HandoffPlugin,
      channel: {
        maxTitleLength: 80,
        openThread: async () => "pg-thread-1",
        renameThread: async () => {},
        post: async (thread: string, text: string) => {
          if (failPost) {
            throw new Error("Simulated channel error");
          }
          posted.push({ thread, text });
        },
        postLocation: async () => {},
      },
    } as ChatRuntime);

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      let notifyError!: () => void;
      const firstError = new Promise<void>((r) => { notifyError = r; });
      // Earlier tests of this file leave open streams in this process whose heartbeat upserts fail here (their
      // session ids are not UUIDs); only the failed post of the notice under test counts.
      await startPresence({ error: (e: unknown) => { if ((e as Error)?.message === "Simulated channel error") notifyError(); } });
      t.mock.timers.tick(60_000);
      await firstError;
      // Wait for notice()'s catch block and any same-tick interval sweep to settle while post is still failing.
      await new Promise((r) => setImmediate(r));
      await returnIdle();

      // Notice failed: away_notice is still NULL in PostgreSQL.
      const before = await pool.query<{ away_notice: string | null }>("SELECT away_notice FROM chat_sessions WHERE id = $1", [sessionId]);
      assert.equal(before.rows[0]?.away_notice, null);
      assert.equal(posted.length, 0);

      // Next sweep retries the failed offline notice, posts once, and marks 'left'.
      failPost = false;
      await returnIdle();
      const after = await pool.query<{ away_notice: string | null }>("SELECT away_notice FROM chat_sessions WHERE id = $1", [sessionId]);
      assert.equal(after.rows[0]?.away_notice, "left");
      assert.deepEqual(posted, [{ thread: "pg-thread-1", text: "Customer left." }]);

      // Another sweep does not duplicate the notice.
      await returnIdle();
      assert.equal(posted.length, 1);
    } finally {
      await stopPresence();
      t.mock.timers.reset();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("defect 1: agentReplied returning no row does not drop a pending failed left retry", async (t) => {
  const sessionId = "sess-defect-1";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sessionId, { mode: "human", away_notice: null, handoff_thread: "thread-d1" }],
  ]);
  const posted: Array<{ thread: string; text: string }> = [];
  let failPost = true;

  useFixture(makePresenceRuntime({
    sessions,
    post: async (thread, text) => {
      if (failPost) {
        failPost = false;
        throw new Error("Transient post outage");
      }
      posted.push({ thread, text });
    },
  }));

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({ error: () => {} });
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(posted.length, 0);
    assert.equal(sessions.get(sessionId)?.away_notice, null);

    // Staff replies before the next sweep: away_notice is still NULL, so 'hinted' matches no row.
    await agentReplied(sessionId);
    assert.equal(posted.length, 0);

    // The pending 'left' retry must still run on the next sweep.
    await returnIdle();
    assert.deepEqual(posted, [{ thread: "thread-d1", text: "Customer left." }]);
    assert.equal(sessions.get(sessionId)?.away_notice, "left");
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});

test("defect 2: rate-limit fallback updates existing keys at capacity without evicting active keys and rejects new keys when full", async () => {
  const limits = { ipDaily: 100, sessionDaily: 100, messageMinute: 2, handoffMinute: 5 };
  const brokenRedis: ChatRedis = {
    isReady: false,
    withCommandOptions: () => ({ eval: async () => { throw new Error("down"); } }),
  };
  const opts: ChatRateOptions = { prefix: `test-cap-${randomUUID()}:`, timezoneOffsetMs: 0 };
  const tBase = 1_760_000_000_000;
  const warn = () => {};

  // Fill fallback map to MAX_FALLBACK_KEYS (10,000) active minute keys.
  for (let i = 0; i < 10_000; i++) {
    const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
    const res = await admitChatRequest(
      { ip, session: `s-${i}`, action: "message", countDaily: false },
      limits,
      opts,
      warn,
      brokenRedis,
      tBase,
    );
    assert.equal(res, null, `expected key ${i} to be admitted while filling capacity`);
  }

  // Bring the oldest active key (ip-0) to its minute limit (2/2).
  assert.equal(
    await admitChatRequest({ ip: "10.0.0.0", session: "s-0", action: "message", countDaily: false }, limits, opts, warn, brokenRedis, tBase + 100),
    null,
  );
  assert.ok(
    (await admitChatRequest({ ip: "10.0.0.0", session: "s-0", action: "message", countDaily: false }, limits, opts, warn, brokenRedis, tBase + 200)) !== null,
    "ip-0 should be rate limited at 2/2",
  );

  // Updating another existing key (ip-1) at full capacity must succeed WITHOUT evicting ip-0.
  assert.equal(
    await admitChatRequest({ ip: "10.0.0.1", session: "s-1", action: "message", countDaily: false }, limits, opts, warn, brokenRedis, tBase + 300),
    null,
  );
  assert.ok(
    (await admitChatRequest({ ip: "10.0.0.0", session: "s-0", action: "message", countDaily: false }, limits, opts, warn, brokenRedis, tBase + 400)) !== null,
    "updating an existing key at capacity must not evict or reset the oldest active key",
  );

  // A brand-new key while all 10,000 keys are still active must be rejected rather than evicting an active key.
  const rejectedNew = await admitChatRequest(
    { ip: "198.51.100.250", session: "s-new", action: "message", countDaily: false },
    limits,
    opts,
    warn,
    brokenRedis,
    tBase + 500,
  );
  assert.ok(rejectedNew !== null, "new key must be rejected when fallback map is full of active counters");
  assert.ok(
    (await admitChatRequest({ ip: "10.0.0.0", session: "s-0", action: "message", countDaily: false }, limits, opts, warn, brokenRedis, tBase + 600)) !== null,
    "rejecting a new key at capacity must not evict active counters",
  );

  // Once the 10,000 keys expire, expired entries are pruned first and the new key is admitted.
  assert.equal(
    await admitChatRequest({ ip: "198.51.100.250", session: "s-new", action: "message", countDaily: false }, limits, opts, warn, brokenRedis, tBase + 61_000),
    null,
  );
});

test("defect 3: left post succeeding with failed DB update retries only the DB write, sends back on reconnect, and never duplicates left", async (t) => {
  const sReconnect = "sess-defect-3-reconnect";
  const sSweep = "sess-defect-3-sweep";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sReconnect, { mode: "human", away_notice: null, handoff_thread: "thread-d3-a" }],
    [sSweep, { mode: "human", away_notice: null, handoff_thread: "thread-d3-b" }],
  ]);
  const posted: Array<{ thread: string; text: string }> = [];
  const failUpdateFor = new Set<string>([sReconnect, sSweep]);

  useFixture(makePresenceRuntime({
    sessions,
    post: async (thread, text) => {
      posted.push({ thread, text });
    },
    beforeAwayUpdate: (_sql, values) => {
      const id = String(values[0]);
      if (failUpdateFor.delete(id)) {
        throw new Error("Simulated DB update failure after channel.post");
      }
    },
  }));

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({ error: () => {} });

    // Both sessions post "left", then their DB UPDATE fails, leaving away_notice = NULL.
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      posted.filter((p) => p.thread === "thread-d3-a").map((p) => p.text),
      ["Customer left."],
    );
    assert.deepEqual(
      posted.filter((p) => p.thread === "thread-d3-b").map((p) => p.text),
      ["Customer left."],
    );
    assert.equal(sessions.get(sReconnect)?.away_notice, null);
    assert.equal(sessions.get(sSweep)?.away_notice, null);

    // Case A: sReconnect reconnects before any sweep -> must flush pending state and send "back", then send "left" on next departure.
    streamOpened(sReconnect);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      posted.filter((p) => p.thread === "thread-d3-a").map((p) => p.text),
      ["Customer left.", "Customer returned."],
      "reconnect after posted left with failed DB write must send back",
    );
    assert.equal(sessions.get(sReconnect)?.away_notice, null);

    streamClosed(sReconnect);
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      posted.filter((p) => p.thread === "thread-d3-a").map((p) => p.text),
      ["Customer left.", "Customer returned.", "Customer left."],
    );
    assert.equal(sessions.get(sReconnect)?.away_notice, "left");

    // Case B: sSweep stays away -> sweep retries ONLY the DB write without posting a duplicate "left".
    await returnIdle();
    assert.deepEqual(
      posted.filter((p) => p.thread === "thread-d3-b").map((p) => p.text),
      ["Customer left."],
      "pending DB write retry must not re-post Customer left.",
    );
    assert.equal(sessions.get(sSweep)?.away_notice, "left");
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});

test("defect 4: failed back notice retries on next sweep and agentReplied does not send notThere while connected", async () => {
  const sessionId = "sess-defect-4";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sessionId, { mode: "human", away_notice: "left", handoff_thread: "thread-d4" }],
  ]);
  const posted: Array<{ thread: string; text: string }> = [];
  let failBackOnce = true;

  useFixture(makePresenceRuntime({
    sessions,
    post: async (thread, text) => {
      if (failBackOnce && text === "Customer returned.") {
        failBackOnce = false;
        throw new Error("Simulated outage on back post");
      }
      posted.push({ thread, text });
    },
  }));

  try {
    // Reconnect fails to post "back", leaving away_notice = 'left' in DB.
    streamOpened(sessionId);
    await new Promise((r) => setImmediate(r));
    assert.equal(posted.length, 0);
    assert.equal(sessions.get(sessionId)?.away_notice, "left");

    // While the customer is connected, a staff reply must NOT send the "not there" hint.
    await agentReplied(sessionId);
    assert.deepEqual(posted, [], "connected customer must not trigger notThere hint");

    // The next sweep retries "back" and clears away_notice to NULL.
    await returnIdle();
    assert.deepEqual(posted, [{ thread: "thread-d4", text: "Customer returned." }]);
    assert.equal(sessions.get(sessionId)?.away_notice, null);
  } finally {
    streamClosed(sessionId);
    await stopPresence();
  }
});

test("defect 5: idle notice uses the per-session queue so a pending left cannot be posted after idle", async (t) => {
  const sessionId = "sess-defect-5";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sessionId, { mode: "human", away_notice: null, handoff_thread: "thread-d5" }],
  ]);
  const posted: string[] = [];
  let leftStartedResolve!: () => void;
  const leftStarted = new Promise<void>((r) => { leftStartedResolve = r; });
  let releaseLeft!: () => void;
  const leftGate = new Promise<void>((r) => { releaseLeft = r; });

  useFixture(makePresenceRuntime({
    sessions,
    idleIds: () => [sessionId],
    post: async (_thread, text) => {
      if (text === "Customer left.") {
        leftStartedResolve();
        await leftGate;
      }
      posted.push(text);
    },
  }));

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    watch(sessionId);
    t.mock.timers.tick(60_000);
    await leftStarted;

    // Trigger returnIdle while "Customer left." is in flight for the same session.
    const idleRun = returnIdle();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(posted, [], "idle post must wait behind the in-flight left notice for the same session");

    releaseLeft();
    await idleRun;
    assert.deepEqual(posted, ["Customer left.", "Idle 30m."]);
  } finally {
    releaseLeft();
    await stopPresence();
    t.mock.timers.reset();
  }
});

test("defect 6: periodic sweep skips ticks while a previous returnIdle sweep is still in flight", async (t) => {
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>();
  let settingsCalls = 0;
  let releaseSecondSweep!: () => void;
  const secondSweepGate = new Promise<void>((r) => { releaseSecondSweep = r; });

  useFixture(makePresenceRuntime({
    sessions,
    post: async () => {},
    settings: async () => {
      settingsCalls++;
      if (settingsCalls === 2) await secondSweepGate;
      return { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 };
    },
  }));

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({ error: () => {} });
    assert.equal(settingsCalls, 1, "startPresence runs initial sweep");

    // 10 interval ticks while the first interval sweep is hung in settings(): must not start overlapping sweeps.
    t.mock.timers.tick(10 * 60_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(settingsCalls, 2, "ticks during an in-flight sweep must be skipped");

    releaseSecondSweep();
    await new Promise((r) => setImmediate(r));

    // Once the in-flight sweep finishes, the next tick runs normally.
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(settingsCalls, 3);
  } finally {
    releaseSecondSweep();
    await stopPresence();
    t.mock.timers.reset();
  }
});

test("stale pendingPost for an earlier human_since episode is dropped without posting to a new episode", async (t) => {
  const sessionId = "sess-episode-post";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null; human_since?: string | null }>([
    [sessionId, { mode: "human", away_notice: null, handoff_thread: "thread-ep", human_since: "2026-01-01 00:00:01.000000+00" }],
  ]);
  const posted: string[] = [];
  let failPost = true;

  useFixture(makePresenceRuntime({
    sessions,
    post: async (_thread, text) => {
      if (failPost) {
        failPost = false;
        throw new Error("Transient post outage");
      }
      posted.push(text);
    },
  }));

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    watch(sessionId);
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(posted, []);

    // Session closes and reopens under a new human_since episode before the next sweep.
    sessions.set(sessionId, {
      mode: "human",
      away_notice: null,
      handoff_thread: "thread-ep",
      human_since: "2026-01-01 00:02:00.000000+00",
    });

    // Sweep must drop the stale pendingPost from episode 1 instead of posting to episode 2.
    await returnIdle();
    assert.deepEqual(posted, []);
    assert.equal(sessions.get(sessionId)?.away_notice, null);
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});

function makePgHandoffRuntime(pool: pg.Pool, opts: {
  shouldFailAwayWrite: () => boolean;
  onAwayWriteError?: () => void;
  onAfterBackSelect?: () => Promise<void>;
  post: (thread: string, text: string) => Promise<void>;
}): ChatRuntime {
  return {
    db: {
      async query(sql: string, params?: unknown[]) {
        if (opts.shouldFailAwayWrite() && sql.includes("UPDATE chat_sessions SET away_notice = 'left'")) {
          if (opts.onAwayWriteError) queueMicrotask(opts.onAwayWriteError);
          throw new Error("Simulated DB outage on away_notice write");
        }
        const result = await pool.query(sql, params);
        if (
          opts.onAfterBackSelect &&
          sql.includes("SELECT handoff_thread AS thread") &&
          sql.includes("away_notice IS NOT NULL") &&
          result.rows.length > 0
        ) {
          await opts.onAfterBackSelect();
        }
        return result;
      },
    },
    redis: { isReady: false, withCommandOptions: () => ({ eval: async () => [0, 0] }) },
    llm: {
      model: "none",
      stream: async () => (async function* () {})(),
      json: async () => ({ content: "{}", promptTokens: 0, completionTokens: 0 }),
    },
    turn: {
      settings: async () => ({ ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }),
      contact: {},
    } as unknown as TurnPlugin,
    handoff: {
      handoffLabel: async () => null,
      staff: {
        languageName: { en: "English" },
        historyLine: (role: string, content: string) => `${role}: ${content}`,
        client: () => "web",
        heading: () => "Handoff",
        source: { button: "Button", system: "System", customerRequest: "Customer request" },
        replyHint: "Reply here.",
        contact: (c: string) => `Contact: ${c}`,
        label: (l: string) => `Label: ${l}`,
        noteHasLabel: () => false,
        history: "History",
        noHistory: "(empty)",
        customer: (text: string) => `Customer: ${text}`,
        customerLocation: () => "Location",
        presence: {
          left: "Customer left.",
          back: "Customer returned.",
          notThere: "Customer offline.",
          idle: (m: number) => `Idle ${m}m.`,
        },
      },
    } as unknown as HandoffPlugin,
    channel: {
      maxTitleLength: 80,
      openThread: async () => "pg-ep-thread",
      renameThread: async () => {},
      post: opts.post,
      postLocation: async () => {},
    },
  } as ChatRuntime;
}

test("case A: stale pendingWrite='left' after closeHumanMode + recordAgentReply reopen does not corrupt new episode", { skip: !dbUrl }, async (t) => {
  const schema = `presence_case_a_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const migrationSql = readFileSync(new URL("../../chat-core/migrations/0001_core.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0002_forward_rejected.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0003_deliveries.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0004_web_streams.sql", import.meta.url), "utf8");
  const sessionId = randomUUID();
  const posted: string[] = [];
  let failAwayWrite = true;
  let awayErrResolve!: () => void;
  const awayErr = new Promise<void>((r) => { awayErrResolve = r; });

  try {
    await pool.query(migrationSql);
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'pg-thread-a', now() - interval '2 minutes')",
      [sessionId],
    );

    useFixture(makePgHandoffRuntime(pool, {
      shouldFailAwayWrite: () => failAwayWrite,
      onAwayWriteError: () => awayErrResolve(),
      post: async (_thread, text) => { posted.push(text); },
    }));

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // Episode 1: customer absent 60s -> "left" posts, DB UPDATE fails -> pendingWrite = ('left', human_since_1).
      watch(sessionId);
      t.mock.timers.tick(60_000);
      await awayErr;
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(posted, ["Customer left."]);

      // DB recovers; staff closes human mode and reopens Episode 2 via recordAgentReply.
      failAwayWrite = false;
      assert.equal(await closeHumanMode(sessionId), true);
      const reopened = await recordAgentReply(sessionId, "Wait, one more detail");
      assert.equal(reopened && "reopened" in reopened && reopened.reopened, true);

      // Next sweep must drop the stale pendingWrite from Episode 1 instead of setting away_notice='left' on Episode 2.
      await returnIdle();
      const afterSweep = await pool.query<{ mode: string; away_notice: string | null }>(
        "SELECT mode, away_notice FROM chat_sessions WHERE id = $1",
        [sessionId],
      );
      assert.deepEqual(afterSweep.rows[0], { mode: "human", away_notice: null });

      // A staff reply during Episode 2's 60s grace period must NOT post premature "Customer offline.".
      await recordAgentReply(sessionId, "Are you still there?");
      assert.deepEqual(posted, ["Customer left."]);

      // After Episode 2's 60s grace period expires, Episode 2 posts its own "Customer left." and marks away_notice='left'.
      t.mock.timers.tick(60_000);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await stopPresence();
      assert.deepEqual(posted, ["Customer left.", "Customer left."]);
      const finalRow = await pool.query<{ away_notice: string | null }>(
        "SELECT away_notice FROM chat_sessions WHERE id = $1",
        [sessionId],
      );
      assert.equal(finalRow.rows[0]?.away_notice, "left");
    } finally {
      await stopPresence();
      t.mock.timers.reset();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("case B: stale pendingWrite='left' + pendingPost='back' after closeHumanMode + new handoff does not post spurious back", { skip: !dbUrl }, async (t) => {
  const schema = `presence_case_b_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const migrationSql = readFileSync(new URL("../../chat-core/migrations/0001_core.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0002_forward_rejected.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0003_deliveries.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0004_web_streams.sql", import.meta.url), "utf8");
  const sessionId = randomUUID();
  const posted: string[] = [];
  let failAwayWrite = true;
  const errWaiters: Array<() => void> = [];
  const nextAwayErr = () => new Promise<void>((r) => { errWaiters.push(r); });

  try {
    await pool.query(migrationSql);
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'pg-thread-b', now() - interval '2 minutes')",
      [sessionId],
    );

    useFixture(makePgHandoffRuntime(pool, {
      shouldFailAwayWrite: () => failAwayWrite,
      onAwayWriteError: () => { errWaiters.shift()?.(); },
      post: async (_thread, text) => { posted.push(text); },
    }));

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // Episode 1: "left" posts, DB UPDATE fails -> pendingWrite = ('left', human_since_1).
      const e1 = nextAwayErr();
      watch(sessionId);
      t.mock.timers.tick(60_000);
      await e1;
      await new Promise((r) => setImmediate(r));

      // Customer reconnects while DB away_notice write still fails -> flushPendingWrite throws -> pendingPost = ('back', human_since_1).
      const e2 = nextAwayErr();
      streamOpened(sessionId);
      await e2;
      await new Promise((r) => setImmediate(r));

      // DB recovers; staff closes Episode 1, then connected customer opens Episode 2 via handoff().
      failAwayWrite = false;
      assert.equal(await closeHumanMode(sessionId), true);
      assert.equal(await handoff(sessionId), true);
      posted.length = 0;

      // Next sweep must drop both stale pendingWrite and stale pendingPost from Episode 1 without posting "Customer returned.".
      await returnIdle();
      assert.deepEqual(posted, []);
      const afterSweep = await pool.query<{ mode: string; away_notice: string | null }>(
        "SELECT mode, away_notice FROM chat_sessions WHERE id = $1",
        [sessionId],
      );
      assert.deepEqual(afterSweep.rows[0], { mode: "human", away_notice: null });
    } finally {
      streamClosed(sessionId);
      await stopPresence();
      t.mock.timers.reset();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("re-review 1a: new episode left after closeHumanMode + reopen does not inherit stale pendingWrite humanSince", { skip: !dbUrl }, async (t) => {
  const schema = `presence_r1a_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const migrationSql = readFileSync(new URL("../../chat-core/migrations/0001_core.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0002_forward_rejected.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0003_deliveries.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0004_web_streams.sql", import.meta.url), "utf8");
  const sessionId = randomUUID();
  const posted: string[] = [];
  let failAwayWrite = true;
  const errWaiters: Array<() => void> = [];
  const nextAwayErr = () => new Promise<void>((r) => { errWaiters.push(r); });

  try {
    await pool.query(migrationSql);
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'pg-thread-r1a', now() - interval '2 minutes')",
      [sessionId],
    );

    useFixture(makePgHandoffRuntime(pool, {
      shouldFailAwayWrite: () => failAwayWrite,
      onAwayWriteError: () => { errWaiters.shift()?.(); },
      post: async (_thread, text) => { posted.push(text); },
    }));

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // Episode 1: left posts, DB UPDATE fails -> pendingWrite holds Episode 1's human_since.
      const e1 = nextAwayErr();
      watch(sessionId);
      t.mock.timers.tick(60_000);
      await e1;
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(posted, ["Customer left."]);

      // Close Episode 1 and reopen Episode 2 via recordAgentReply while away_notice writes still fail.
      assert.equal(await closeHumanMode(sessionId), true);
      const reopened = await recordAgentReply(sessionId, "Reopening");
      assert.equal(reopened && "reopened" in reopened && reopened.reopened, true);

      // Episode 2: nobody connects for 60s while away_notice writes still fail.
      const e2 = nextAwayErr();
      t.mock.timers.tick(60_000);
      await e2;
      await new Promise((r) => setImmediate(r));

      // DB recovers; subsequent returnIdle must deliver Episode 2's left notice and mark away_notice='left'.
      failAwayWrite = false;
      await returnIdle();
      await returnIdle();
      assert.deepEqual(posted, ["Customer left.", "Customer left."]);
      const finalRow = await pool.query<{ away_notice: string | null }>(
        "SELECT away_notice FROM chat_sessions WHERE id = $1",
        [sessionId],
      );
      assert.equal(finalRow.rows[0]?.away_notice, "left");
    } finally {
      await stopPresence();
      t.mock.timers.reset();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("re-review 1b: flushPendingWrite failure on an external episode change does not bind new left to the old human_since", { skip: !dbUrl }, async (t) => {
  const schema = `presence_r1b_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const migrationSql = readFileSync(new URL("../../chat-core/migrations/0001_core.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0002_forward_rejected.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0003_deliveries.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0004_web_streams.sql", import.meta.url), "utf8");
  const sessionId = randomUUID();
  const posted: string[] = [];
  let failAwayWrite = true;
  const errWaiters: Array<() => void> = [];
  const nextAwayErr = () => new Promise<void>((r) => { errWaiters.push(r); });

  try {
    await pool.query(migrationSql);
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since) VALUES ($1, 'web', 'en', 'human', 'pg-thread-r1b', now() - interval '2 minutes')",
      [sessionId],
    );

    useFixture(makePgHandoffRuntime(pool, {
      shouldFailAwayWrite: () => failAwayWrite,
      onAwayWriteError: () => { errWaiters.shift()?.(); },
      post: async (_thread, text) => { posted.push(text); },
    }));

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // Episode 1: left posts, DB UPDATE fails -> pendingWrite holds Episode 1's human_since.
      const e1 = nextAwayErr();
      watch(sessionId);
      t.mock.timers.tick(60_000);
      await e1;
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(posted, ["Customer left."]);

      // Simulate an external process closing and reopening Episode 2 (new human_since, no local epoch bump).
      await pool.query(
        "UPDATE chat_sessions SET mode = 'human', human_since = now(), away_notice = NULL WHERE id = $1",
        [sessionId],
      );

      // Episode 2: nobody connects for 60s; flushPendingWrite throws on the old Episode 1 write.
      const e2 = nextAwayErr();
      watch(sessionId);
      t.mock.timers.tick(60_000);
      await e2;
      await new Promise((r) => setImmediate(r));

      // DB recovers; returnIdle flushes the stale Episode 1 write (0 rows) and must still post Episode 2's left.
      failAwayWrite = false;
      await returnIdle();
      assert.deepEqual(posted, ["Customer left.", "Customer left."]);
      const finalRow = await pool.query<{ away_notice: string | null }>(
        "SELECT away_notice FROM chat_sessions WHERE id = $1",
        [sessionId],
      );
      assert.equal(finalRow.rows[0]?.away_notice, "left");
    } finally {
      await stopPresence();
      t.mock.timers.reset();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("re-review 2: failed back retry aborts before channel.post when session closes and reopens after SELECT", { skip: !dbUrl }, async (t) => {
  const schema = `presence_r2_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const migrationSql = readFileSync(new URL("../../chat-core/migrations/0001_core.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0002_forward_rejected.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0003_deliveries.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0004_web_streams.sql", import.meta.url), "utf8");
  const sessionId = randomUUID();
  const posted: string[] = [];
  let failFirstBackPost = true;
  let closeAndReopenOnRetrySelect = false;
  let firstBackFailedResolve!: () => void;
  const firstBackFailed = new Promise<void>((r) => { firstBackFailedResolve = r; });

  try {
    await pool.query(migrationSql);
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread, human_since, away_notice) VALUES ($1, 'web', 'en', 'human', 'pg-thread-r2', now() - interval '2 minutes', 'left')",
      [sessionId],
    );

    useFixture(makePgHandoffRuntime(pool, {
      shouldFailAwayWrite: () => false,
      onAfterBackSelect: async () => {
        if (!closeAndReopenOnRetrySelect) return;
        closeAndReopenOnRetrySelect = false;
        // Session passed Episode 1's human_since SELECT, then closes and reopens as Episode 2 before channel.post runs.
        assert.equal(await closeHumanMode(sessionId), true);
        assert.equal(await handoff(sessionId), true);
        posted.length = 0; // inspect only notices posted after Episode 2's handoff summary
      },
      post: async (_thread, text) => {
        if (failFirstBackPost && text === "Customer returned.") {
          failFirstBackPost = false;
          queueMicrotask(() => firstBackFailedResolve());
          throw new Error("Simulated channel outage on back");
        }
        posted.push(text);
      },
    }));

    try {
      // Episode 1: customer reconnects; first "back" post fails -> queued in pendingPost.
      streamOpened(sessionId);
      await firstBackFailed;
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(posted, []);

      // Next sweep retries "back"; SELECT passes Episode 1's human_since check, then Episode 1 closes and Episode 2 opens before channel.post.
      closeAndReopenOnRetrySelect = true;
      await returnIdle();
      assert.deepEqual(posted, [], "stale Customer returned. must not be posted after close/reopen between SELECT and channel.post");
    } finally {
      streamClosed(sessionId);
      await stopPresence();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("epoch eviction of 10000 other sessions does not drop a pending left post or pending away_notice write", { skip: !dbUrl }, async (t) => {
  const schema = `presence_epoch_evict_${randomUUID().replace(/-/g, "")}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  const migrationSql = readFileSync(new URL("../../chat-core/migrations/0001_core.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0002_forward_rejected.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0003_deliveries.sql", import.meta.url), "utf8") + readFileSync(new URL("../../chat-core/migrations/0004_web_streams.sql", import.meta.url), "utf8");
  const sPost = randomUUID();
  const sWrite = randomUUID();
  const posted: Array<{ thread: string; text: string }> = [];
  let failFirstLeftPost = true;
  let failAwayWrite = true;
  let postErrResolve!: () => void;
  const postErr = new Promise<void>((r) => { postErrResolve = r; });
  let writeErrResolve!: () => void;
  const writeErr = new Promise<void>((r) => { writeErrResolve = r; });

  try {
    await pool.query(migrationSql);
    await pool.query(
      "INSERT INTO chat_sessions (id, channel, locale, mode, handoff_thread) VALUES ($1, 'web', 'en', 'ai', 'pg-evict-post'), ($2, 'web', 'en', 'ai', 'pg-evict-write')",
      [sPost, sWrite],
    );

    useFixture(makePgHandoffRuntime(pool, {
      shouldFailAwayWrite: () => failAwayWrite,
      onAwayWriteError: () => { writeErrResolve(); },
      post: async (thread, text) => {
        if (thread === "pg-evict-post" && failFirstLeftPost && text === "Customer left.") {
          failFirstLeftPost = false;
          queueMicrotask(() => postErrResolve());
          throw new Error("Simulated transient outage on left post");
        }
        posted.push({ thread, text });
      },
    }));

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    try {
      // Reopen both sessions via recordAgentReply so both bump sessionEpoch (> 0) and start 60s watch timers.
      assert.equal(reopenedOf(await recordAgentReply(sPost, "Reopening post session")), true);
      assert.equal(reopenedOf(await recordAgentReply(sWrite, "Reopening write session")), true);
      const postEpochBefore = sessionEpoch(sPost);
      const writeEpochBefore = sessionEpoch(sWrite);
      assert.ok(postEpochBefore > 0);
      assert.ok(writeEpochBefore > 0);

      // 60s elapses: sPost fails on channel.post (queued in pendingPost); sWrite posts and fails on DB UPDATE (queued in pendingWrite).
      t.mock.timers.tick(60_000);
      await Promise.all([postErr, writeErr]);
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(posted, [{ thread: "pg-evict-write", text: "Customer left." }]);

      // 10,050 unrelated sessions bump epochs, exceeding MAX_TRACKED_EPOCHS (10,000).
      for (let i = 0; i < 10_050; i++) {
        bumpSessionEpoch(`unrelated-evict-session-${i}`);
      }
      assert.equal(sessionEpoch(sPost), postEpochBefore, "pendingPost session epoch must remain pinned across 10,000+ other bumps");
      assert.equal(sessionEpoch(sWrite), writeEpochBefore, "pendingWrite session epoch must remain pinned across 10,000+ other bumps");

      // DB recovers; returnIdle must flush sWrite's DB update without duplicate post and deliver sPost's pending left.
      failAwayWrite = false;
      await returnIdle();
      await returnIdle();
      assert.deepEqual(posted, [
        { thread: "pg-evict-write", text: "Customer left." },
        { thread: "pg-evict-post", text: "Customer left." },
      ]);
      const { rows } = await pool.query<{ id: string; away_notice: string | null }>(
        "SELECT id, away_notice FROM chat_sessions WHERE id = ANY($1) ORDER BY id",
        [[sPost, sWrite]],
      );
      for (const r of rows) {
        assert.equal(r.away_notice, "left", `expected away_notice='left' for ${r.id}`);
      }

      // After both retries complete and pins are released, unpinned epochs remain bounded at MAX_TRACKED_EPOCHS.
      for (let i = 0; i < 10_050; i++) {
        bumpSessionEpoch(`unrelated-post-cleanup-${i}`);
      }
      assert.equal(sessionEpoch(sPost), 0, "released session epoch must be evictable once retries finish");
      assert.equal(sessionEpoch(sWrite), 0, "released session epoch must be evictable once retries finish");
    } finally {
      await stopPresence();
      t.mock.timers.reset();
    }
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

test("runSerially pins its session epoch across 10000+ unrelated bumps while still observing a real bump", async () => {
  const sid = `serial-pin-${randomUUID()}`;
  const initialEpoch = bumpSessionEpoch(sid);
  assert.ok(initialEpoch > 0);

  await runSerially(sid, async () => {
    for (let i = 0; i < 10_050; i++) {
      bumpSessionEpoch(`other-serial-${i}`);
    }
    assert.equal(sessionEpoch(sid), initialEpoch, "active runSerially session must not be evicted");

    // A real mode transition on the pinned session is still observed immediately.
    const nextEpoch = bumpSessionEpoch(sid);
    assert.ok(nextEpoch > initialEpoch);
    assert.equal(sessionEpoch(sid), nextEpoch);
  });

  // After runSerially completes, the pin is released so unpinned cache stays bounded.
  for (let i = 0; i < 10_050; i++) {
    bumpSessionEpoch(`other-serial-after-${i}`);
  }
  assert.equal(sessionEpoch(sid), 0);
});

test("direct runAiTurn pins its session epoch across 10001 unrelated bumps and releases the pin afterward", async () => {
  const sid = randomUUID();
  const initialEpoch = bumpSessionEpoch(sid);
  assert.ok(initialEpoch > 0);

  useFixture({
    db: {
      async query(sql: string) {
        if (sql.includes("FROM chat_messages") && sql.includes("role = 'assistant'")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO chat_messages") && !sql.includes("WITH s AS")) {
          return { rows: [{ id: "101" }], rowCount: 1 };
        }
        if (sql.includes("WITH s AS")) {
          return { rows: [{ id: "102" }], rowCount: 1 };
        }
        if (sql.includes("FROM chat_sessions")) {
          return {
            rows: [{
              id: sid,
              channel: "telegram",
              locale: "en",
              mode: "ai",
              handoff_thread: null,
              last_message_id: "101",
              pending_action: null,
              shared_location: null,
              customer_contact: null,
              pending_handoff: null,
              human_since: null,
              away_notice: null,
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    },
    redis: { isReady: false, withCommandOptions: () => ({ eval: async () => [0, 0] }) },
    llm: {
      model: "fake-llm",
      async stream() {
        return (async function* () {
          // 10,001 unrelated session bumps occur mid-turn while nothing changes on sid.
          for (let i = 0; i < 10_001; i++) {
            bumpSessionEpoch(`direct-turn-other-${i}`);
          }
          yield { type: "text", text: "Hello back!" };
          yield { type: "usage", prompt: 5, completion: 5 };
        })();
      },
      async json() { return { content: "{}", promptTokens: 0, completionTokens: 0 }; },
    },
    turn: {
      locales: ["en"],
      async settings() { return { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 }; },
      languageOf: () => "en",
      askedForPlace: () => false,
      formatStored: (c: string) => c,
      text: { connecting: { en: "Connecting..." }, askContact: { en: "Contact?" }, withoutHandoffAnnouncement: (t: string) => t },
      rateLimit: { prefix: "p:", timezoneOffsetMs: 0 },
      limitNotice: () => ({ code: "limit", message: "Slow down" }),
      contact: {},
      async beforeModel() { return { state: {} }; },
      keepsPendingAction: () => false,
      async modelRequest() { return { system: "Test", tools: [] }; },
      selectCalls: (_s, calls) => calls,
      async finalize(_turn, _state, draft) { return { text: draft.text, status: "complete", handoff: false }; },
      failureNote: () => "Failed",
    } as TurnPlugin,
    handoff: {
      async handoffLabel() { return null; },
      staff: {
        languageName: { en: "English" },
        historyLine: (r: string, c: string) => `${r}: ${c}`,
        client: () => "telegram",
        heading: () => "Handoff",
        source: { button: "Button", system: "System", customerRequest: "Req" },
        replyHint: "Reply",
        contact: (c: string) => c,
        label: (l: string) => l,
        noteHasLabel: () => false,
        history: "History",
        noHistory: "None",
        customer: (t: string) => t,
        customerLocation: () => "loc",
        presence: { left: "Left", back: "Back", notThere: "Offline", idle: (m: number) => `Idle ${m}m` },
      },
    } as HandoffPlugin,
    channel: {
      maxTitleLength: 80,
      openThread: async () => "t1",
      renameThread: async () => {},
      post: async () => {},
      postLocation: async () => {},
    },
  } as ChatRuntime);

  const result = await runAiTurn({
    session: {
      id: sid,
      channel: "telegram",
      locale: "en",
      mode: "ai",
      handoff_thread: null,
      shared_location: null,
      draft_version: null,
      customer_contact: null,
      pending_handoff: null,
    },
    siteLocale: "en",
    language: "en",
    messages: [{ role: "user", content: "Hi" }],
    lastContent: "Hi",
    stored: "Hi",
    settings: { ipDaily: 20, sessionDaily: 20, messageMinute: 10, handoffMinute: 5, idleMinutes: 30 },
    signal: new AbortController().signal,
    log: { error() {}, warn() {} },
  });

  assert.deepEqual(result, { kind: "reply", text: "Hello back!" });

  // After runAiTurn finishes, the pin is released so unpinned epochs remain bounded.
  for (let i = 0; i < 10_050; i++) {
    bumpSessionEpoch(`direct-turn-after-${i}`);
  }
  assert.equal(sessionEpoch(sid), 0);
});

test("presence enqueue does not leak notice epoch pin or break queue when a prior job rejects", async () => {
  const sid = `enqueue-reject-${randomUUID()}`;
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sid, { mode: "human", away_notice: "left", handoff_thread: "thread-rej" }],
  ]);
  const posted: string[] = [];
  let releaseFirstPost!: () => void;
  const firstPostGate = new Promise<void>((r) => { releaseFirstPost = r; });
  let firstPostStartedResolve!: () => void;
  const firstPostStarted = new Promise<void>((r) => { firstPostStartedResolve = r; });
  let failFirst = true;

  useFixture(makePresenceRuntime({
    sessions,
    post: async (_thread, text) => {
      if (failFirst) {
        failFirst = false;
        firstPostStartedResolve();
        await firstPostGate;
        throw new Error("First post failed");
      }
      posted.push(text);
    },
  }));

  try {
    // Configure a logger whose error() throws, forcing the first queued job in presence.ts to reject if unguarded.
    await startPresence({
      error: () => { throw new Error("Logger failure"); },
    });
    const initialEpoch = bumpSessionEpoch(sid);
    assert.ok(initialEpoch > 0);

    // Job 1 (agentReplied) blocks in channel.post, then fails and throws inside log.error.
    const firstJob = agentReplied(sid).catch(() => {});
    await firstPostStarted;

    // Job 2 (agentReplied) queues behind Job 1; it must still run and release its epoch pin even if Job 1 rejects.
    const secondJob = agentReplied(sid);
    releaseFirstPost();
    await Promise.all([firstJob, secondJob]);

    assert.deepEqual(posted, ["Customer offline."]);

    // After both jobs complete, no epoch pin may remain leaked on sid.
    for (let i = 0; i < 10_050; i++) {
      bumpSessionEpoch(`enqueue-reject-after-${i}`);
    }
    assert.equal(sessionEpoch(sid), 0, "queued notice pin must be released even when a prior job rejects");
  } finally {
    releaseFirstPost();
    await stopPresence();
  }
});

test("throwing logger.error does not prevent registering pendingPost or pendingWrite retries", async (t) => {
  const sPost = `log-throw-post-${randomUUID()}`;
  const sWrite = `log-throw-write-${randomUUID()}`;
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sPost, { mode: "human", away_notice: null, handoff_thread: "thread-log-post" }],
    [sWrite, { mode: "human", away_notice: null, handoff_thread: "thread-log-write" }],
  ]);
  const posted: Array<{ thread: string; text: string }> = [];
  let failPost = true;
  let failUpdate = true;

  useFixture(makePresenceRuntime({
    sessions,
    post: async (thread, text) => {
      if (thread === "thread-log-post" && failPost) {
        failPost = false;
        throw new Error("Simulated post failure");
      }
      posted.push({ thread, text });
    },
    beforeAwayUpdate: (_sql, values) => {
      if (String(values[0]) === sWrite && failUpdate) {
        failUpdate = false;
        throw new Error("Simulated DB update failure");
      }
    },
  }));

  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({
      error: () => { throw new Error("Simulated logger failure"); },
    });

    // 60s elapses: sPost fails on channel.post (and logger.error throws); sWrite posts and fails on DB UPDATE (and logger.error throws).
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(posted, [{ thread: "thread-log-write", text: "Customer left." }]);
    assert.equal(sessions.get(sPost)?.away_notice, null);
    assert.equal(sessions.get(sWrite)?.away_notice, null);

    // Next sweep must retry sPost's left post and flush sWrite's DB update without duplicate post.
    await returnIdle();
    assert.deepEqual(posted, [
      { thread: "thread-log-write", text: "Customer left." },
      { thread: "thread-log-post", text: "Customer left." },
    ]);
    assert.equal(sessions.get(sPost)?.away_notice, "left");
    assert.equal(sessions.get(sWrite)?.away_notice, "left");
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});

test("a left notice whose post outlived the presence lock is recorded but never posted again", async (t) => {
  const sessionId = "sess-lock-timeout-left";
  const sessions = new Map<string, { mode: "ai" | "human"; away_notice: string | null; handoff_thread: string | null }>([
    [sessionId, { mode: "human", away_notice: null, handoff_thread: "thread-lock-timeout" }],
  ]);
  const posted: string[] = [];
  let finishFirstPost!: () => void;
  const firstPostStarted = Promise.withResolvers<void>();
  useFixture(makePresenceRuntime({
    sessions,
    post: async (_thread, text) => {
      if (posted.length === 0 && !finishFirstPost) {
        firstPostStarted.resolve();
        await new Promise<void>((resolve) => { finishFirstPost = resolve; });
      }
      posted.push(text);
    },
  }));
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    await startPresence({ error: () => {}, warn: () => {} } as any);
    t.mock.timers.tick(60_000); // the customer has been away a minute: "left" is posted, and the post hangs
    await firstPostStarted.promise;
    t.mock.timers.tick(30_000); // the presence lock times out while the post is in flight
    await flushAsync();
    await returnIdle(); // the retry sweep runs while the first post is still in flight
    finishFirstPost(); // the first post went through after all
    await flushAsync();
    await returnIdle();
    assert.deepEqual(posted, ["Customer left."], "the notice is not posted a second time");
    assert.equal(sessions.get(sessionId)?.away_notice, "left", "the notice counts as posted");
  } finally {
    await stopPresence();
    t.mock.timers.reset();
  }
});
