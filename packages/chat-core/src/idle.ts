import { agentOf, presenceOf, type ChatContext } from "./context.js";
import { withJobLock } from "./locks.js";

const SWEEP_MS = 60_000;

export type IdleHandback = ReturnType<typeof createIdleHandback>;

// Gives conversations of every channel in which neither side has written for the configured interval back to the AI,
// and tells the thread. Runs once at start and then every minute.
export function createIdleHandback(ctx: ChatContext) {
  let sweep: NodeJS.Timeout | undefined;
  let activeSweep: Promise<void> | undefined;

  function logError(err: unknown) {
    try {
      ctx.logger.error(err);
    } catch {
      // a throwing logger must not stop the sweep
    }
  }

  function returnIdle(): Promise<void> {
    if (activeSweep) return activeSweep;
    const run = (async () => {
      try {
        // one process at a time hands sessions back; a sweep stuck past the job timeout is given up (stop() then
        // never waits longer than that)
        await withJobLock(ctx.db, "idle-handback", ctx.logger, sweepOnce);
      } catch (err) {
        logError(err);
      }
    })();
    activeSweep = run;
    void run.finally(() => {
      if (activeSweep === run) activeSweep = undefined;
    });
    return run;
  }

  async function sweepOnce() {
    {
      {
        const { idleMinutes } = await ctx.turn.settings();
        const { rows } = await ctx.db.query<{ id: string; thread: string | null; channel: string }>(
          `UPDATE chat_sessions SET mode = 'ai', human_since = NULL, away_notice = NULL, pending_handoff = NULL
           WHERE mode = 'human' AND greatest(last_message_at, human_since) <= now() - make_interval(mins => $1)
           RETURNING id, handoff_thread AS thread, channel`, [idleMinutes],
        );
        for (const s of rows) {
          ctx.queue.bumpSessionEpoch(s.id);
          ctx.live.publish(s.id, { type: "mode", mode: "ai" });
          ctx.emit({ type: "handback_idle", sessionId: s.id, idleMinutes });
          await presenceOf(ctx, s.channel)?.handedBack(s.id).catch(logError);
          if (s.thread && ctx.agent) {
            try {
              await agentOf(ctx).post(s.thread, ctx.handoff.staff.presence.idle(idleMinutes));
            } catch (err) {
              logError(err);
            }
          }
        }
      }
    }
  }

  async function start() {
    await returnIdle();
    if (sweep) clearInterval(sweep);
    sweep = setInterval(() => {
      if (!activeSweep) void returnIdle();
    }, SWEEP_MS);
  }

  async function stop() {
    if (sweep) clearInterval(sweep);
    sweep = undefined;
    await activeSweep;
  }

  return { returnIdle, start, stop };
}

