import { publish } from "./events.js";
import { bumpSessionEpoch } from "./queue.js";
import { chatRuntime } from "./runtime.js";

// While a person answers a conversation (mode human), its handoff thread is told whether the customer still has
// the website open, and a conversation nobody writes in for the configured interval goes back to the AI.
// "Open" means an open event stream (GET /chat/:sessionId/events) from any tab. The open streams and the timers
// are kept in this process, like the events themselves. What the thread was last told is in
// chat_sessions.away_notice, so a restart neither repeats a notice nor forgets to say that the customer is back.

const AWAY_AFTER_MS = 60_000; // loading another page or a short network drop is not leaving
const SWEEP_MS = 60_000;

let log: { error: (e: unknown) => void } = console;

const streams = new Map<string, number>(); // open event streams per session
const leaving = new Map<string, NodeJS.Timeout>(); // sessions whose last stream closed less than a minute ago
const retryLeft = new Set<string>(); // sessions whose "left" notice failed to post and should retry on the next sweep
let sweep: NodeJS.Timeout | undefined;
let generation = 0;

const last = new Map<string, Promise<void>>(); // the notice of a session that is on its way
const activeSweeps = new Set<Promise<void>>(); // in-flight returnIdle() sweeps

// Checks whether the thread needs this notice, posts it, and marks chat_sessions.away_notice only after the post
// succeeds so a failed post does not lose the notice. The notices of a session go out one after another, so
// "is back" cannot overtake "has left".
function notice(sessionId: string, set: string, when: string, text: string, retryOnFailure = false) {
  const runGen = generation;
  const job = (last.get(sessionId) ?? Promise.resolve()).then(async () => {
    let posted = false;
    try {
      const { db, channel } = chatRuntime();
      const { rows } = await db.query<{ thread: string | null }>(
        `SELECT handoff_thread AS thread FROM chat_sessions WHERE id = $1 AND mode = 'human' AND away_notice ${when}`,
        [sessionId],
      );
      const thread = rows[0]?.thread;
      if (!thread) {
        retryLeft.delete(sessionId);
        return;
      }
      await channel.post(thread, text);
      posted = true;
      retryLeft.delete(sessionId);
      await db.query(
        `UPDATE chat_sessions SET away_notice = ${set} WHERE id = $1 AND mode = 'human' AND away_notice ${when}`,
        [sessionId],
      );
    } catch (err) {
      log.error(err);
      if (retryOnFailure && !posted && !streams.has(sessionId) && runGen === generation) {
        retryLeft.add(sessionId);
      }
    } finally {
      if (last.get(sessionId) === job) last.delete(sessionId);
    }
  });
  last.set(sessionId, job);
  return job;
}

// A chat window connected.
export function streamOpened(sessionId: string) {
  const open = (streams.get(sessionId) ?? 0) + 1;
  streams.set(sessionId, open);
  clearTimeout(leaving.get(sessionId));
  leaving.delete(sessionId);
  retryLeft.delete(sessionId);
  if (open === 1) void notice(sessionId, "NULL", "IS NOT NULL", chatRuntime().handoff.staff.presence.back);
}

// A chat window disconnected. The customer has left when no other tab is connected and none connects within a minute.
export function streamClosed(sessionId: string) {
  const open = (streams.get(sessionId) ?? 1) - 1;
  if (open > 0) streams.set(sessionId, open);
  else {
    streams.delete(sessionId);
    watch(sessionId);
  }
}

// Starts the minute after which a customer without an open window counts as gone. Also called when a conversation
// is handed to a person, and at start for the conversations that are with one.
export function watch(sessionId: string) {
  if (streams.has(sessionId) || leaving.has(sessionId)) return;
  leaving.set(sessionId, setTimeout(() => {
    leaving.delete(sessionId);
    void notice(sessionId, "'left'", "IS NULL", chatRuntime().handoff.staff.presence.left, true);
  }, AWAY_AFTER_MS));
}

// An agent wrote a reply: says once per absence that the customer is not there to read it.
export async function agentReplied(sessionId: string) {
  await notice(sessionId, "'hinted'", "= 'left'", chatRuntime().handoff.staff.presence.notThere);
}

// Gives conversations in which neither side has written for the configured interval back to the AI,
// and retries any offline notices whose earlier post failed.
export function returnIdle(): Promise<void> {
  const runGen = generation;
  const pendingRetries = [...retryLeft];
  retryLeft.clear();
  const run = (async () => {
    let retriesStarted = false;
    try {
      const { db, channel, handoff: { staff }, turn } = chatRuntime();
      const { idleMinutes } = await turn.settings();
      const { rows } = await db.query<{ id: string; thread: string | null }>(
        `UPDATE chat_sessions SET mode = 'ai', human_since = NULL, away_notice = NULL, pending_handoff = NULL
         WHERE mode = 'human' AND greatest(last_message_at, human_since) <= now() - make_interval(mins => $1)
         RETURNING id, handoff_thread AS thread`, [idleMinutes],
      );
      const returnedIds = new Set<string>();
      for (const s of rows) {
        returnedIds.add(s.id);
        retryLeft.delete(s.id);
        bumpSessionEpoch(s.id);
        publish(s.id, { type: "mode", mode: "ai" });
        if (s.thread) {
          await channel.post(s.thread, staff.presence.idle(idleMinutes)).catch((err) => log.error(err));
        }
      }
      if (runGen !== generation || pendingRetries.length === 0) return;
      retriesStarted = true;
      for (const sessionId of pendingRetries) {
        if (runGen !== generation) break;
        if (!returnedIds.has(sessionId) && !streams.has(sessionId) && !leaving.has(sessionId)) {
          await notice(sessionId, "'left'", "IS NULL", staff.presence.left, true);
        }
      }
    } catch (err) {
      if (!retriesStarted && runGen === generation) {
        for (const sessionId of pendingRetries) {
          if (!streams.has(sessionId)) retryLeft.add(sessionId);
        }
      }
      log.error(err);
    }
  })();
  activeSweeps.add(run);
  void run.finally(() => activeSweeps.delete(run));
  return run;
}

// At start nobody is connected yet: every web/app conversation with a person gets its minute, which the browsers that
// are still there end by reconnecting. Telegram private chats have no SSE stream and are excluded from away notices.
export async function startPresence(logger: typeof log) {
  log = logger;
  const runId = ++generation;
  await returnIdle();
  if (runId !== generation) return;
  const { rows } = await chatRuntime().db.query<{ id: string }>(
    "SELECT id FROM chat_sessions WHERE mode = 'human' AND away_notice IS NULL AND channel <> 'telegram'",
  );
  if (runId !== generation) return;
  for (const s of rows) watch(s.id);
  if (sweep) clearInterval(sweep);
  sweep = setInterval(() => { void returnIdle(); }, SWEEP_MS);
}

// Stops the periodic idle sweep, clears all pending away-notice timers, and waits for in-flight sends to finish.
export async function stopPresence(): Promise<void> {
  const stoppedGeneration = ++generation;
  if (sweep) {
    clearInterval(sweep);
    sweep = undefined;
  }
  for (const timer of leaving.values()) clearTimeout(timer);
  leaving.clear();
  retryLeft.clear();
  while (last.size > 0 || activeSweeps.size > 0) {
    await Promise.allSettled([...last.values(), ...activeSweeps]);
    if (generation !== stoppedGeneration) break;
  }
}
