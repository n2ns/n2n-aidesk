import { agentOf, customerOf, type ChatContext } from "./context.js";
import { outsideSessionLock } from "./locks.js";

const LEASE_MINUTES = 5; // a claimed row is retried after this if its process died while sending
// one deliver() call is given up after this (well inside the lease, so no other process takes the row meanwhile)
const DELIVER_TIMEOUT_MS = 2 * 60_000;
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 5 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;
const POLL_MS = 2_000;
const CONCURRENCY = 4;
const DEFAULT_FAILED_NOTICE = "The message was saved, but it could not be delivered to the customer.";

type DeliveryRow = {
  id: string;
  session_id: string;
  message_id: string;
  channel: string;
  sent_parts: number;
  attempts: number;
  age_ms: number;
  content: string;
};

export type Outbox = ReturnType<typeof createOutbox>;

// Delivers the rows of chat_deliveries through each session's customer channel: oldest pending row of a session first,
// sessions in parallel, retries with backoff (2 s doubling to 5 min, or the platform's retry_after), and gives up
// after 24 h or on a permanent error, telling the thread once.
export function createOutbox(ctx: ChatContext, options: { deliverTimeoutMs?: number } = {}) {
  const deliverTimeoutMs = options.deliverTimeoutMs ?? DELIVER_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  let stopping = true;
  let workers = 0;
  let again = false;
  const idle = new Set<() => void>();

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
    const { rows } = await ctx.db.query<DeliveryRow>(
      `UPDATE chat_deliveries d
       SET attempts = d.attempts + 1, next_attempt_at = now() + make_interval(mins => $1)
       WHERE d.id = (
         SELECT c.id FROM chat_deliveries c
         WHERE c.status = 'pending' AND c.next_attempt_at <= now()
           AND c.channel = ANY($2::text[])
           AND c.id = (SELECT min(p.id) FROM chat_deliveries p WHERE p.session_id = c.session_id AND p.status = 'pending')
         ORDER BY c.next_attempt_at, c.id
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING d.id::text, d.session_id, d.message_id::text, d.channel, d.sent_parts, d.attempts,
         (extract(epoch from now() - d.created_at) * 1000)::float8 AS age_ms,
         (SELECT content FROM chat_messages WHERE id = d.message_id) AS content`,
      [LEASE_MINUTES, channels],
    );
    return rows[0];
  }

  async function fail(row: DeliveryRow, error: string) {
    const { rows } = await ctx.db.query<{ thread: string | null }>(
      `WITH f AS (
         UPDATE chat_deliveries SET status = 'failed', last_error = $2
         WHERE id = $1 AND status = 'pending' AND attempts = $3
         RETURNING session_id
       )
       SELECT s.handoff_thread AS thread FROM chat_sessions s JOIN f ON f.session_id = s.id`,
      [row.id, error, row.attempts],
    );
    if (!rows.length) return;
    ctx.emit({ type: "delivery_failed", sessionId: row.session_id, channel: row.channel, messageId: Number(row.message_id), error });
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
      const sending = customer.deliver({ sessionId: row.session_id }, { id: Number(row.message_id), content: row.content }, {
        sentParts: row.sent_parts,
        signal: ac.signal,
        onPart: async (sentParts) => {
          await ctx.db.query(
            "UPDATE chat_deliveries SET sent_parts = GREATEST(sent_parts, $2) WHERE id = $1 AND status = 'pending' AND attempts = $3",
            [row.id, sentParts, row.attempts],
          );
        },
      });
      sending.catch(() => {}); // after a timeout its result is no longer wanted
      await Promise.race([
        sending,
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
      await ctx.db.query(
        "UPDATE chat_deliveries SET next_attempt_at = now() + make_interval(secs => $2), last_error = $3 WHERE id = $1 AND status = 'pending' AND attempts = $4",
        [row.id, delay / 1000, error, row.attempts],
      );
      return;
    } finally {
      clearTimeout(timer);
    }
    const { rowCount } = await ctx.db.query(
      "UPDATE chat_deliveries SET status = 'sent', last_error = NULL WHERE id = $1 AND status = 'pending' AND attempts = $2",
      [row.id, row.attempts],
    );
    if (rowCount === 1) {
      ctx.emit({ type: "agent_reply_delivered", sessionId: row.session_id, channel: row.channel, messageId: Number(row.message_id) });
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
        if (workers < CONCURRENCY) outsideSessionLock(() => { void work(); });
        try {
          await deliver(row);
        } catch (err) {
          logError(err);
        }
      }
    } finally {
      workers--;
      if (again && !stopping && workers < CONCURRENCY) {
        again = false;
        outsideSessionLock(() => { void work(); });
      } else if (workers === 0) {
        for (const resolve of [...idle]) resolve();
        idle.clear();
      }
    }
  }

  // New rows may be due: look now (the poll also finds them within POLL_MS).
  function kick() {
    if (stopping) return;
    if (workers < CONCURRENCY) outsideSessionLock(() => { void work(); });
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
    timer = outsideSessionLock(() => setInterval(kick, POLL_MS));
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
