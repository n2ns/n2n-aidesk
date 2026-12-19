import { randomUUID } from "node:crypto";
import { agentOf, outsideSessionLock, SessionLockTimeout, withJobLock, withSessionLock, type ChatContext } from "@n2ns/chat-core/internal";

const AWAY_AFTER_MS = 60_000; // loading another page or a short network drop is not leaving
const SWEEP_MS = 60_000;
const HEARTBEAT_MS = 15_000; // each process refreshes its chat_web_streams rows this often
const PRESENCE_LOCK_MS = 30_000;

type NoticeKind = "left" | "back" | "hinted";
type PendingPost = { kind: "left" | "back"; humanSince: string | null | undefined; epoch: number; release: () => void };
type PendingWrite = { kind: NoticeKind; humanSince: string | null; epoch: number; release: () => void };

const NOTICE_SQL: Record<NoticeKind, { set: string; when: string }> = {
  left: { set: "'left'", when: "IS NULL" },
  back: { set: "NULL", when: "IS NOT NULL" },
  hinted: { set: "'hinted'", when: "= 'left'" },
};

export type WebPresence = ReturnType<typeof createWebPresence>;

// Tells a handed-over conversation's thread whether the customer still has the website open: "left" a minute after
// the last chat window (SSE stream) closed, "back" when one opens again, "not there" when staff reply to an absent
// customer. What the thread was last told is in chat_sessions.away_notice, so a restart neither repeats a notice nor
// forgets to say that the customer is back. Streams and timers are kept in this process.
export function createWebPresence(ctx: ChatContext, channelId: string) {
  const { pinSessionEpoch, sessionEpoch } = ctx.queue;
  // this process in chat_web_streams
  const processId = randomUUID();
  let heartbeat: NodeJS.Timeout | undefined;

  const streams = new Map<string, number>(); // open event streams per session
  const streamWrites = new Map<string, Promise<void>>(); // per-session serialized chat_web_streams sync
  const streamWriteDirty = new Set<string>();
  const leaving = new Map<string, NodeJS.Timeout>(); // sessions whose last stream closed less than a minute ago
  const pendingPost = new Map<string, PendingPost>(); // notices whose post failed and should retry on the next sweep
  const pendingWrite = new Map<string, PendingWrite>(); // notices already posted whose DB UPDATE failed and should retry write-only
  let sweep: NodeJS.Timeout | undefined;
  let generation = 0;

  const last = new Map<string, Promise<void>>(); // per-session queue serializing away/back/hinted/idle posts and DB writes
  let activeSweep: Promise<void> | undefined; // in-flight retryPending/sweepAbsent cycle

  function logError(err: unknown) {
    try {
      ctx.logger.error(err);
    } catch {
      // Never allow a throwing logger to drop retry bookkeeping or reject a presence queue promise.
    }
  }

  // Serializes chat_web_streams updates per session and coalesces rapid open/close sequences so a DELETE can never
  // overtake an earlier INSERT and leave a ghost row behind.
  function syncStreams(sessionId: string): Promise<void> {
    const existing = streamWrites.get(sessionId);
    if (existing) {
      streamWriteDirty.add(sessionId);
      return existing;
    }
    const run = outsideSessionLock(() => (async () => {
      for (;;) {
        streamWriteDirty.delete(sessionId);
        const count = streams.get(sessionId) ?? 0;
        try {
          if (count > 0) {
            await ctx.db.query(
              `INSERT INTO chat_web_streams (session_id, process_id, streams, seen_at) VALUES ($1, $2, $3, now())
               ON CONFLICT (session_id, process_id) DO UPDATE SET streams = EXCLUDED.streams, seen_at = now()`,
              [sessionId, processId, count],
            );
          } else {
            await ctx.db.query("DELETE FROM chat_web_streams WHERE session_id = $1 AND process_id = $2", [sessionId, processId]);
          }
        } catch (err) {
          logError(err);
        }
        if (!streamWriteDirty.has(sessionId)) break;
      }
    })().finally(() => {
      if (streamWrites.get(sessionId) === run) streamWrites.delete(sessionId);
    }));
    streamWrites.set(sessionId, run);
    return run;
  }

  // Upserts every currently open stream row of this process through the per-session sync queue, so heartbeat refreshes
  // recover failed initial INSERTs without ever resurrecting a session closed concurrently or racing with stop().
  async function refreshStreams() {
    if (streams.size === 0) return;
    await Promise.all([...streams.keys()].map((id) => syncStreams(id)));
  }

  // True when another process has a window of the session open (refreshed within 45 seconds).
  async function othersWatching(sessionId: string) {
    const { rows } = await ctx.db.query(
      "SELECT 1 FROM chat_web_streams WHERE session_id = $1 AND process_id <> $2 AND seen_at > now() - interval '45 seconds' LIMIT 1",
      [sessionId, processId],
    );
    return rows.length > 0;
  }

  function humanSinceClause(humanSince: string | null | undefined): { sql: string; params: string[] } {
    if (humanSince === undefined) return { sql: "", params: [] };
    if (humanSince === null) return { sql: " AND human_since IS NULL", params: [] };
    return { sql: " AND human_since = $2::timestamptz", params: [humanSince] };
  }

  function setPendingPost(sessionId: string, kind: "left" | "back", humanSince: string | null | undefined, epoch: number) {
    const prev = pendingPost.get(sessionId);
    const release = pinSessionEpoch(sessionId);
    pendingPost.set(sessionId, { kind, humanSince, epoch, release });
    prev?.release();
  }

  function deletePendingPost(sessionId: string) {
    const prev = pendingPost.get(sessionId);
    if (!prev) return;
    pendingPost.delete(sessionId);
    prev.release();
  }

  function clearPendingPost(sessionId: string, kind: NoticeKind, maxEpoch: number) {
    const pending = pendingPost.get(sessionId);
    if (pending && pending.kind === kind && pending.epoch <= maxEpoch) {
      pendingPost.delete(sessionId);
      pending.release();
    }
  }

  function setPendingWrite(sessionId: string, kind: NoticeKind, humanSince: string | null, epoch: number) {
    const prev = pendingWrite.get(sessionId);
    const release = pinSessionEpoch(sessionId);
    pendingWrite.set(sessionId, { kind, humanSince, epoch, release });
    prev?.release();
  }

  function deletePendingWrite(sessionId: string, expected?: PendingWrite) {
    const prev = pendingWrite.get(sessionId);
    if (!prev || (expected && prev !== expected)) return;
    pendingWrite.delete(sessionId);
    prev.release();
  }

  function enqueue(sessionId: string, work: () => Promise<void>): Promise<void> {
    const job = outsideSessionLock(() => (last.get(sessionId) ?? Promise.resolve())
      .then(work, work)
      .catch(() => {})
      .finally(() => {
        if (last.get(sessionId) === job) last.delete(sessionId);
      }));
    last.set(sessionId, job);
    return job;
  }

  // Retries a failed away_notice DB update for a notice that was already posted, without posting it again.
  // Scoped to the original episode (both sessionEpoch and human_since) so a stale write cannot mutate a reopened session.
  async function flushPendingWrite(sessionId: string) {
    const pending = pendingWrite.get(sessionId);
    if (!pending) return;
    if (pending.epoch !== sessionEpoch(sessionId)) {
      deletePendingWrite(sessionId, pending);
      return;
    }
    const { set, when } = NOTICE_SQL[pending.kind];
    const guard = humanSinceClause(pending.humanSince);
    await ctx.db.query(
      `UPDATE chat_sessions SET away_notice = ${set} WHERE id = $1 AND mode = 'human' AND away_notice ${when}${guard.sql}`,
      [sessionId, ...guard.params],
    );
    deletePendingWrite(sessionId, pending);
  }

  // Checks whether the thread needs this notice, posts it, and marks chat_sessions.away_notice only after the post
  // succeeds so a failed post does not lose the notice. If the post succeeds and the DB write fails, only the DB write
  // is retried so the notice is never posted twice. Pending retries carry sessionEpoch and human_since so notices from
  // an earlier human-mode episode are dropped after close/reopen, and sessionEpoch is rechecked synchronously right
  // before channel.post so no await sits between the check and posting. The notices of a session go out one after
  // another, so "is back" cannot overtake "has left" and a pending "has left" cannot post after "idle".
  function notice(
    sessionId: string,
    kind: NoticeKind,
    text: string,
    expected?: { humanSince?: string | null; epoch?: number },
  ) {
    const runGen = generation;
    const releasePin = pinSessionEpoch(sessionId);
    const triggerEpoch = expected?.epoch ?? sessionEpoch(sessionId);
    const expectedHumanSince = expected?.humanSince;
    const { set, when } = NOTICE_SQL[kind];
    return enqueue(sessionId, async () => {
      let posted = false;
      let postStarted = false;
      let rowHumanSince: string | null | undefined = expectedHumanSince;
      try {
        if (sessionEpoch(sessionId) !== triggerEpoch) {
          clearPendingPost(sessionId, kind, triggerEpoch);
          return;
        }
        await flushPendingWrite(sessionId);
        if (sessionEpoch(sessionId) !== triggerEpoch) {
          clearPendingPost(sessionId, kind, triggerEpoch);
          return;
        }
        if (kind === "hinted" && streams.has(sessionId)) return;
        if (kind === "left" && streams.has(sessionId)) {
          clearPendingPost(sessionId, "left", triggerEpoch);
          return;
        }
        if (kind === "back" && !streams.has(sessionId)) {
          clearPendingPost(sessionId, "back", triggerEpoch);
          return;
        }
        // one process at a time checks, posts and records a notice of this session, so none is posted twice
        await withSessionLock(ctx.db, `presence:${sessionId}`, PRESENCE_LOCK_MS, ctx.logger, async () => {
          const { db } = ctx;
          const channel = agentOf(ctx);
          // a window open in another process means the customer is there (checked inside the presence lock)
          if ((kind === "left" || kind === "hinted") && await othersWatching(sessionId)) {
            clearPendingPost(sessionId, kind, triggerEpoch);
            return;
          }
          const selectGuard = humanSinceClause(expectedHumanSince);
          const { rows } = await db.query<{ thread: string | null; human_since?: string | null }>(
            `SELECT handoff_thread AS thread, human_since::text AS human_since FROM chat_sessions WHERE id = $1 AND mode = 'human' AND away_notice ${when}${selectGuard.sql}`,
            [sessionId, ...selectGuard.params],
          );
          const row = rows[0];
          const thread = row?.thread;
          if (!thread) {
            // Only clear a pending retry for this exact notice kind; an unrelated empty query (such as "hinted")
            // must not drop a pending "left" or "back" retry.
            clearPendingPost(sessionId, kind, triggerEpoch);
            return;
          }
          const humanSince = row.human_since ?? null;
          rowHumanSince = humanSince;
          // Synchronous recheck right before channel.post (zero awaits between check and post): abort if a mode
          // transition occurred or stream state flipped while SELECT was in flight.
          if (
            sessionEpoch(sessionId) !== triggerEpoch ||
            (kind === "hinted" && streams.has(sessionId)) ||
            (kind === "left" && streams.has(sessionId)) ||
            (kind === "back" && !streams.has(sessionId))
          ) {
            clearPendingPost(sessionId, kind, triggerEpoch);
            return;
          }
          postStarted = true;
          await channel.post(thread, text);
          posted = true;
          clearPendingPost(sessionId, kind, triggerEpoch);
          const updateGuard = humanSinceClause(humanSince);
          await db.query(
            `UPDATE chat_sessions SET away_notice = ${set} WHERE id = $1 AND mode = 'human' AND away_notice ${when}${updateGuard.sql}`,
            [sessionId, ...updateGuard.params],
          );
        });
      } catch (err) {
        if (sessionEpoch(sessionId) !== triggerEpoch) {
          clearPendingPost(sessionId, kind, triggerEpoch);
        } else if (runGen === generation) {
          // a post still in flight when the presence lock timed out may yet arrive: it counts as posted, so the
          // notice is only recorded and never posted again (missing one notice is better than a duplicate)
          if (posted || (postStarted && err instanceof SessionLockTimeout)) {
            setPendingWrite(sessionId, kind, rowHumanSince ?? null, triggerEpoch);
          } else if (kind === "left" && !streams.has(sessionId)) {
            setPendingPost(sessionId, "left", rowHumanSince, triggerEpoch);
          } else if (kind === "back" && streams.has(sessionId)) {
            setPendingPost(sessionId, "back", rowHumanSince, triggerEpoch);
          }
        }
        logError(err);
      }
    }).finally(releasePin);
  }

  // A chat window connected.
  function streamOpened(sessionId: string) {
    if (!ctx.agent) return;
    const open = (streams.get(sessionId) ?? 0) + 1;
    streams.set(sessionId, open);
    syncStreams(sessionId);
    clearTimeout(leaving.get(sessionId));
    leaving.delete(sessionId);
    if (pendingPost.get(sessionId)?.kind === "left") deletePendingPost(sessionId);
    if (open === 1) void notice(sessionId, "back", ctx.handoff.staff.presence.back);
  }

  // A chat window disconnected. The customer has left when no other tab is connected and none connects within a minute.
  function streamClosed(sessionId: string) {
    if (!ctx.agent) return;
    const open = (streams.get(sessionId) ?? 1) - 1;
    if (open > 0) streams.set(sessionId, open);
    else streams.delete(sessionId);
    syncStreams(sessionId);
    if (open <= 0) {
      if (pendingPost.get(sessionId)?.kind === "back") deletePendingPost(sessionId);
      watch(sessionId);
    }
  }

  // Starts the minute after which a customer without an open window counts as gone. Also called when a conversation
  // is handed to a person, and at start for the conversations that are with one.
  function watch(sessionId: string) {
    if (!ctx.agent) return;
    if (streams.has(sessionId) || leaving.has(sessionId)) return;
    leaving.set(sessionId, outsideSessionLock(() => setTimeout(() => {
      leaving.delete(sessionId);
      void notice(sessionId, "left", ctx.handoff.staff.presence.left);
    }, AWAY_AFTER_MS)));
  }

  // An agent wrote a reply: says once per absence that the customer is not there to read it.
  async function agentReplied(sessionId: string) {
    if (!ctx.agent) return;
    await notice(sessionId, "hinted", ctx.handoff.staff.presence.notThere);
  }

  // Retries away/back posts that failed and away_notice writes that failed after their post.
  async function retryPendingOnce(runGen: number) {
    const { staff } = ctx.handoff;
    for (const sessionId of [...pendingWrite.keys()]) {
      if (runGen !== generation) break;
      await enqueue(sessionId, async () => {
        if (runGen !== generation) return;
        try {
          await flushPendingWrite(sessionId);
        } catch (err) {
          logError(err);
        }
      });
    }
    for (const [sessionId, pending] of [...pendingPost.entries()]) {
      if (runGen !== generation) break;
      if (pending.epoch !== sessionEpoch(sessionId)) {
        clearPendingPost(sessionId, pending.kind, pending.epoch);
        continue;
      }
      if (pending.kind === "left" && !streams.has(sessionId) && !leaving.has(sessionId)) {
        await notice(sessionId, "left", staff.presence.left, pending);
      } else if (pending.kind === "back" && streams.has(sessionId)) {
        await notice(sessionId, "back", staff.presence.back, pending);
      }
    }
  }

  function retryPending(): Promise<void> {
    if (activeSweep) return activeSweep;
    const runGen = generation;
    const run = outsideSessionLock(() => retryPendingOnce(runGen).catch(logError));
    activeSweep = run;
    void run.finally(() => {
      if (activeSweep === run) activeSweep = undefined;
    });
    return run;
  }

  // Cleans up expired rows from dead processes and posts "left" for handed-over sessions of this channel without an
  // open window in any process; one process at a time runs the scan under the job lock.
  async function sweepAbsentOnce() {
    if (!ctx.agent) return;
    let absentIds: string[] = [];
    await withJobLock(ctx.db, `web-presence:${channelId}`, ctx.logger, async () => {
      await ctx.db.query("DELETE FROM chat_web_streams WHERE seen_at <= now() - interval '45 seconds'");
      const { rows } = await ctx.db.query<{ id: string }>(
        `SELECT s.id FROM chat_sessions s
         WHERE s.mode = 'human' AND s.channel = $1 AND s.away_notice IS NULL
           AND s.human_since <= now() - make_interval(secs => $2)
           AND NOT EXISTS (SELECT 1 FROM chat_web_streams w WHERE w.session_id = s.id AND w.seen_at > now() - interval '45 seconds')`,
        [channelId, AWAY_AFTER_MS / 1000],
      );
      absentIds = rows.map((r) => r.id);
    });
    for (const id of absentIds) {
      if (streams.has(id) || leaving.has(id)) continue;
      await notice(id, "left", ctx.handoff.staff.presence.left);
    }
  }

  function sweepAbsent(): Promise<void> {
    if (activeSweep) return activeSweep;
    const run = outsideSessionLock(() => sweepAbsentOnce().catch(logError));
    activeSweep = run;
    void run.finally(() => {
      if (activeSweep === run) activeSweep = undefined;
    });
    return run;
  }

  function runSweepCycle(): Promise<void> {
    if (activeSweep) return activeSweep;
    const runGen = generation;
    const run = outsideSessionLock(() => (async () => {
      try {
        await retryPendingOnce(runGen);
        if (runGen === generation) await sweepAbsentOnce();
      } catch (err) {
        logError(err);
      }
    })());
    activeSweep = run;
    void run.finally(() => {
      if (activeSweep === run) activeSweep = undefined;
    });
    return run;
  }

  // The session went back to AI: its timers and pending notices end, after the notices already being posted.
  function handedBack(sessionId: string): Promise<void> {
    clearTimeout(leaving.get(sessionId));
    leaving.delete(sessionId);
    deletePendingWrite(sessionId);
    deletePendingPost(sessionId);
    return enqueue(sessionId, async () => {
      deletePendingWrite(sessionId);
      deletePendingPost(sessionId);
    });
  }

  // At start nobody is connected yet: every conversation of this channel with a person gets its minute, which the
  // browsers that are still there end by reconnecting.
  async function start() {
    const runId = ++generation;
    const { rows } = await ctx.db.query<{ id: string }>(
      "SELECT id FROM chat_sessions WHERE mode = 'human' AND away_notice IS NULL AND channel = $1",
      [channelId],
    );
    if (runId !== generation) return;
    for (const s of rows) watch(s.id);
    if (sweep) clearInterval(sweep);
    sweep = outsideSessionLock(() => setInterval(() => {
      if (!activeSweep) void runSweepCycle();
    }, SWEEP_MS));
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = outsideSessionLock(() => setInterval(() => {
      void refreshStreams().catch(logError);
    }, HEARTBEAT_MS));
    heartbeat.unref?.();
  }

  // Stops the retry sweep, clears all pending away-notice timers, deletes this process's stream rows, and waits for
  // in-flight sends and sweeps to finish.
  async function stop(): Promise<void> {
    const stoppedGeneration = ++generation;
    if (sweep) {
      clearInterval(sweep);
      sweep = undefined;
    }
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    for (const timer of leaving.values()) clearTimeout(timer);
    leaving.clear();
    for (const pending of pendingPost.values()) pending.release();
    pendingPost.clear();
    for (const pending of pendingWrite.values()) pending.release();
    pendingWrite.clear();
    while (streamWrites.size > 0) {
      await Promise.allSettled([...streamWrites.values()]);
      if (generation !== stoppedGeneration) break;
    }
    await outsideSessionLock(() =>
      ctx.db.query("DELETE FROM chat_web_streams WHERE process_id = $1", [processId]),
    ).catch(logError);
    while (last.size > 0 || activeSweep || streamWrites.size > 0) {
      await Promise.allSettled([
        ...last.values(),
        ...streamWrites.values(),
        ...(activeSweep ? [activeSweep] : []),
      ]);
      if (generation !== stoppedGeneration) break;
    }
  }

  return { streamOpened, streamClosed, watch, agentReplied, handedBack, retryPending, sweepAbsent, refreshStreams, start, stop, processId };
}
