import { agentOf, customerOf, type ChatContext } from "./context.js";

// one deliver() call is given up after this; the row is then retried with backoff
const DELIVER_TIMEOUT_MS = 2 * 60_000;
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 5 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;
const POLL_MS = 2_000;
const CONCURRENCY = 4;
const DEFAULT_FAILED_NOTICE = "The message was saved, but it could not be delivered to the customer.";

type DeliveryRow = {
  id: number;
  session_id: string;
  message_id: number;
  channel: string;
  sent_parts: number;
  attempts: number;
  age_ms: number;
  content: string;
};

export type Outbox = ReturnType<typeof createOutbox>;

// Delivers the rows of chat_deliveries through each session's customer channel, as a background task of this process:
// one row of a session at a time, its oldest pending row first, sessions in parallel, retries with backoff (2 s
// doubling to 5 min, or the platform's retry_after), and gives up after 24 h or on a permanent error, telling the
// thread once. Rows stay in the database, so a restart continues where it stopped.
export function createOutbox(ctx: ChatContext, options: { deliverTimeoutMs?: number } = {}) {
  const deliverTimeoutMs = options.deliverTimeoutMs ?? DELIVER_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  let stopping = true;
  let workers = 0;
  let again = false;
  const idle = new Set<() => void>();
  // the sessions whose row is being sent now: their next row waits
  const sending = new Set<string>();

  function logError(err: unknown) {
    try {
      ctx.logger.error(err);
    } catch {
      // a throwing logger must not stop deliveries
    }
  }

  async function claim(): Promise<DeliveryRow | undefined> {
    const channels = [...ctx.customers.keys()];
    if (channels.length === 0) return undefined;
    return ctx.db.transaction(() => {
      const now = Date.now();
      const due = ctx.db.get<{ id: number }>(
        `SELECT c.id FROM chat_deliveries c
         WHERE c.status = 'pending' AND c.next_attempt_at <= ?
           AND c.channel IN (SELECT value FROM json_each(?))
           AND c.session_id NOT IN (SELECT value FROM json_each(?))
           AND c.id = (SELECT min(p.id) FROM chat_deliveries p WHERE p.session_id = c.session_id AND p.status = 'pending')
         ORDER BY c.next_attempt_at, c.id
         LIMIT 1`,
        now, JSON.stringify(channels), JSON.stringify([...sending]),
      );
      if (!due) return undefined;
      ctx.db.run("UPDATE chat_deliveries SET attempts = attempts + 1 WHERE id = ?", due.id);
      const row = ctx.db.get<DeliveryRow>(
        `SELECT d.id, d.session_id, d.message_id, d.channel, d.sent_parts, d.attempts, ? - d.created_at AS age_ms,
           (SELECT content FROM chat_messages WHERE id = d.message_id) AS content
         FROM chat_deliveries d WHERE d.id = ?`,
        now, due.id,
      );
      if (!row) return undefined;
      sending.add(row.session_id.toLowerCase());
      return { ...row };
    });
  }

  async function fail(row: DeliveryRow, error: string) {
    const rows = ctx.db.transaction(() => {
      const { changes } = ctx.db.run(
        "UPDATE chat_deliveries SET status = 'failed', last_error = ? WHERE id = ? AND status = 'pending'",
        error, row.id,
      );
      if (!changes) return [];
      return ctx.db.all<{ thread: string | null }>("SELECT handoff_thread AS thread FROM chat_sessions WHERE id = ?", row.session_id);
    });
    if (!rows.length) return;
    ctx.emit({ type: "delivery_failed", sessionId: row.session_id, channel: row.channel, messageId: row.message_id, error });
    const thread = rows[0].thread;
    if (thread && ctx.agent) {
      await agentOf(ctx).post(thread, ctx.handoff.staff.deliveryFailed ?? DEFAULT_FAILED_NOTICE).catch(logError);
    }
  }

  async function deliver(row: DeliveryRow) {
    const customer = customerOf(ctx, row.channel);
    if (!customer) {
      await fail(row, `no customer channel "${row.channel}"`);
      return;
    }
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const call = customer.deliver({ sessionId: row.session_id }, { id: row.message_id, content: row.content }, {
        sentParts: row.sent_parts,
        signal: ac.signal,
        // a call given up after its timeout may still report parts: only the current attempt records them
        onPart: async (sentParts) => {
          ctx.db.run(
            "UPDATE chat_deliveries SET sent_parts = max(sent_parts, ?) WHERE id = ? AND status = 'pending' AND attempts = ?",
            sentParts, row.id, row.attempts,
          );
        },
      });
      call.catch(() => {}); // after a timeout its result is no longer wanted
      await Promise.race([
        call,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`The delivery did not finish within ${deliverTimeoutMs} ms`);
            ac.abort(err);
            reject(err);
          }, deliverTimeoutMs);
        }),
      ]);
    } catch (err) {
      const error = String((err as Error)?.message ?? err).slice(0, 200);
      const permanent = (err as { permanent?: unknown } | null)?.permanent === true;
      if (permanent || row.age_ms >= GIVE_UP_MS) {
        await fail(row, error);
        return;
      }
      const retryAfter = (err as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
      const delay = typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : Math.min(BASE_DELAY_MS * 2 ** Math.max(0, row.attempts - 1), MAX_DELAY_MS);
      ctx.db.run(
        "UPDATE chat_deliveries SET next_attempt_at = ?, last_error = ? WHERE id = ? AND status = 'pending'",
        Date.now() + delay, error, row.id,
      );
      return;
    } finally {
      clearTimeout(timer);
    }
    const { changes } = ctx.db.run(
      "UPDATE chat_deliveries SET status = 'sent', last_error = NULL WHERE id = ? AND status = 'pending'",
      row.id,
    );
    if (changes === 1) {
      ctx.emit({ type: "agent_reply_delivered", sessionId: row.session_id, channel: row.channel, messageId: row.message_id });
    }
  }

  async function work() {
    workers++;
    try {
      for (;;) {
        if (stopping) return;
        let row: DeliveryRow | undefined;
        try {
          row = await claim();
        } catch (err) {
          logError(err);
          return;
        }
        if (!row) return;
        // another due row may be waiting behind this one: let one more worker look
        if (workers < CONCURRENCY) void work();
        try {
          await deliver(row);
        } catch (err) {
          logError(err);
        } finally {
          sending.delete(row.session_id.toLowerCase());
        }
      }
    } finally {
      workers--;
      if (again && !stopping && workers < CONCURRENCY) {
        again = false;
        void work();
      } else if (workers === 0) {
        for (const resolve of [...idle]) resolve();
        idle.clear();
      }
    }
  }

  // New rows may be due: look now (the poll also finds them within POLL_MS).
  function kick() {
    if (stopping) return;
    if (workers < CONCURRENCY) void work();
    else again = true;
  }

  // Resolves when no worker is running (for shutdown and tests).
  function drained(): Promise<void> {
    if (workers === 0) return Promise.resolve();
    return new Promise((resolve) => idle.add(resolve));
  }

  function start() {
    stopping = false;
    if (timer) clearInterval(timer);
    timer = setInterval(kick, POLL_MS);
    timer.unref?.();
    kick();
  }

  async function stop() {
    stopping = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    await drained();
  }

  return { kick, drained, start, stop };
}
