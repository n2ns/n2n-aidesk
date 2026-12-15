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
let sweep: NodeJS.Timeout | undefined;
let generation = 0;

const last = new Map<string, Promise<void>>(); // the notice of a session that is on its way

// Changes what the thread was told and, if that changed anything, tells it. The condition makes each notice
// go out once, and only for a conversation that is with a person. The notices of a session go out one after
// another, so "is back" cannot overtake "has left".
function notice(sessionId: string, set: string, when: string, text: string) {
  const job = (last.get(sessionId) ?? Promise.resolve()).then(async () => {
    try {
      const { db, channel } = chatRuntime();
      const { rows } = await db.query<{ thread: string | null }>(
        `UPDATE chat_sessions SET away_notice = ${set} WHERE id = $1 AND mode = 'human' AND away_notice ${when}
         RETURNING handoff_thread AS thread`,
        [sessionId],
      );
      if (rows[0]?.thread) await channel.post(rows[0].thread, text);
    } catch (err) {
      log.error(err);
    }
    if (last.get(sessionId) === job) last.delete(sessionId);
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
    void notice(sessionId, "'left'", "IS NULL", chatRuntime().handoff.staff.presence.left);
  }, AWAY_AFTER_MS));
}

// An agent wrote a reply: says once per absence that the customer is not there to read it.
export async function agentReplied(sessionId: string) {
  await notice(sessionId, "'hinted'", "= 'left'", chatRuntime().handoff.staff.presence.notThere);
}

// Gives conversations in which neither side has written for the configured interval back to the AI.
export async function returnIdle() {
  try {
    const { db, channel, handoff: { staff }, turn } = chatRuntime();
    const { idleMinutes } = await turn.settings();
    const { rows } = await db.query<{ id: string; thread: string | null }>(
      `UPDATE chat_sessions SET mode = 'ai', human_since = NULL, away_notice = NULL, pending_handoff = NULL
       WHERE mode = 'human' AND greatest(last_message_at, human_since) <= now() - make_interval(mins => $1)
       RETURNING id, handoff_thread AS thread`, [idleMinutes],
    );
    for (const s of rows) {
      bumpSessionEpoch(s.id);
      publish(s.id, { type: "mode", mode: "ai" });
      if (s.thread) {
        await channel.post(s.thread, staff.presence.idle(idleMinutes)).catch((err) => log.error(err));
      }
    }
  } catch (err) {
    log.error(err);
  }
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
  sweep = setInterval(returnIdle, SWEEP_MS);
}

// Stops the periodic idle sweep and clears all pending away-notice timers so a host app can shut down cleanly.
export function stopPresence() {
  generation++;
  if (sweep) {
    clearInterval(sweep);
    sweep = undefined;
  }
  for (const timer of leaving.values()) clearTimeout(timer);
  leaving.clear();
}
