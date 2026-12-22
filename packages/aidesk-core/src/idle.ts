import type { CoreChatSettings } from "./types.js";
import { agentOf, presenceOf, type ChatContext } from "./context.js";
import { JOB_TIMEOUT_MS, withTimeLimit } from "./time-limit.js";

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
        // a sweep stuck past the job timeout is given up (stop() then never waits longer than that)
        await withTimeLimit("The job idle-handback", JOB_TIMEOUT_MS, sweepOnce);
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

  // An unusable settings read leaves the session's last successful result intact.
  function remember(sessionId: string, settings: CoreChatSettings) {
    if (ctx.turn.fixedSettings || settings.idleMinutesSource === "fallback") return;
    const minutes = settings.idleMinutesSource === "configured" ? null : settings.idleMinutes;
    ctx.db.run("UPDATE chat_sessions SET idle_minutes = ? WHERE id = ? AND idle_minutes IS NOT ?", minutes, sessionId, minutes);
  }

  async function sweepOnce() {
    const { idleMinutes } = await ctx.turn.settings();
    const rows = ctx.db.transaction(() => {
      const changed = ctx.db.all<{ id: string; thread: string | null; channel: string; minutes: number | null }>(
        `UPDATE chat_sessions SET mode = 'ai', shared_location = NULL, pending_action = NULL, pending_handoff = NULL,
           human_since = NULL, away_notice = NULL
         WHERE mode = 'human' AND max(last_message_at, COALESCE(human_since, last_message_at)) <= ? - COALESCE(idle_minutes, ?) * 60000
           AND id NOT IN (SELECT value FROM json_each(?))
         RETURNING id, handoff_thread AS thread, channel, idle_minutes AS minutes`,
        Date.now(), idleMinutes, JSON.stringify(ctx.queue.busySessions()),
      );
      for (const s of changed) ctx.emit({ type: "handback_idle", sessionId: s.id, idleMinutes: s.minutes ?? idleMinutes });
      return changed;
    });
    // Publish every committed transition before awaiting any channel I/O.
    const notifications = rows.map((s) => {
      const epoch = ctx.queue.bumpSessionEpoch(s.id);
      ctx.live.publish(s.id, { type: "mode", mode: "ai" });
      return { ...s, epoch };
    });
    for (const s of notifications) {
      const stillIdle = () => ctx.queue.sessionEpoch(s.id) === s.epoch;
      if (!stillIdle()) continue;
      await presenceOf(ctx, s.channel)?.handedBack(s.id).catch(logError);
      if (s.thread && ctx.agent && stillIdle()) {
        try {
          await agentOf(ctx).post(s.thread, ctx.handoff.staff.presence.idle(s.minutes ?? idleMinutes));
        } catch (err) {
          logError(err);
        }
      }
    }
  }

  async function start() {
    if (ctx.turn.fixedSettings) ctx.db.run("UPDATE chat_sessions SET idle_minutes = NULL WHERE idle_minutes IS NOT NULL");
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

  return { remember, returnIdle, start, stop };
}

