import { randomUUID } from "node:crypto";
import type { ChatRedis } from "../types.js";

const DEFAULT_PENDING_LOCK_SECONDS = 60;
const MAX_FALLBACK_KEYS = 10_000;
const REDIS_TIMEOUT_MS = 500;

const ACQUIRE_LOCK = `
  if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2]) then
    return 1
  end
  return 0
`;

const COMMIT_COOLDOWN = `
  redis.call('SET', KEYS[1], 'sent', 'EX', ARGV[1])
  return 1
`;

const RELEASE_LOCK = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

export type CooldownAlertOptions = {
  redis?: ChatRedis;
  prefix: string;
  cooldownSeconds: number;
  send: (text: string) => Promise<void>;
  pendingLockSeconds?: number;
  now?: () => number;
  onError?: (err: unknown) => void;
};

// Creates an alert sender that delivers at most one notification per key within cooldownSeconds.
// Uses Redis when configured and ready; falls back to a bounded in-memory map otherwise.
export function createCooldownAlert(options: CooldownAlertOptions): (key: string, text: string) => Promise<boolean> {
  if (!Number.isFinite(options.cooldownSeconds) || options.cooldownSeconds <= 0) {
    throw new RangeError("cooldownSeconds must be a positive finite number");
  }
  const pendingLockSeconds = options.pendingLockSeconds ?? DEFAULT_PENDING_LOCK_SECONDS;
  if (!Number.isFinite(pendingLockSeconds) || pendingLockSeconds <= 0) {
    throw new RangeError("pendingLockSeconds must be a positive finite number");
  }
  const cooldownSeconds = Math.ceil(options.cooldownSeconds);
  const lockSeconds = Math.ceil(pendingLockSeconds);
  const now = options.now ?? (() => Date.now());
  const onError = options.onError ?? ((err: unknown) => console.error(err));

  const pending = new Set<string>();
  const memoryCooldowns = new Map<string, number>();

  function pruneMemory(currentMs: number) {
    for (const [k, expiresAt] of memoryCooldowns) {
      if (expiresAt <= currentMs) memoryCooldowns.delete(k);
    }
    while (memoryCooldowns.size >= MAX_FALLBACK_KEYS) {
      const oldest = memoryCooldowns.keys().next().value;
      if (oldest === undefined) break;
      memoryCooldowns.delete(oldest);
    }
  }

  function isMemoryCoolingDown(fullKey: string, currentMs: number): boolean {
    const expiresAt = memoryCooldowns.get(fullKey);
    if (expiresAt === undefined) return false;
    if (expiresAt <= currentMs) {
      memoryCooldowns.delete(fullKey);
      return false;
    }
    return true;
  }

  function setMemoryCooldown(fullKey: string, currentMs: number) {
    if (!memoryCooldowns.has(fullKey) && memoryCooldowns.size >= MAX_FALLBACK_KEYS) {
      pruneMemory(currentMs);
    }
    memoryCooldowns.set(fullKey, currentMs + cooldownSeconds * 1000);
  }

  async function tryRedisAcquire(fullKey: string, lockToken: string): Promise<"acquired" | "suppressed" | "unavailable"> {
    const redis = options.redis;
    if (!redis || !redis.isReady) return "unavailable";
    try {
      const res = await redis
        .withCommandOptions({ timeout: REDIS_TIMEOUT_MS, rejectInFlight: true })
        .eval(ACQUIRE_LOCK, { keys: [fullKey], arguments: [lockToken, String(lockSeconds)] });
      return Number(res) === 1 ? "acquired" : "suppressed";
    } catch {
      return "unavailable";
    }
  }

  async function commitRedisCooldown(fullKey: string): Promise<void> {
    const redis = options.redis;
    if (!redis || !redis.isReady) return;
    await redis
      .withCommandOptions({ timeout: REDIS_TIMEOUT_MS, rejectInFlight: true })
      .eval(COMMIT_COOLDOWN, { keys: [fullKey], arguments: [String(cooldownSeconds)] });
  }

  async function releaseRedisLock(fullKey: string, lockToken: string): Promise<void> {
    const redis = options.redis;
    if (!redis || !redis.isReady) return;
    await redis
      .withCommandOptions({ timeout: REDIS_TIMEOUT_MS, rejectInFlight: true })
      .eval(RELEASE_LOCK, { keys: [fullKey], arguments: [lockToken] });
  }

  return async (key: string, text: string): Promise<boolean> => {
    const fullKey = `${options.prefix}${key}`;
    if (pending.has(fullKey)) return false;
    if (isMemoryCoolingDown(fullKey, now())) return false;
    pending.add(fullKey);

    const lockToken = randomUUID();
    let acquiredInRedis = false;
    try {
      const redisState = await tryRedisAcquire(fullKey, lockToken);
      if (redisState === "suppressed") return false;
      if (redisState === "acquired") {
        acquiredInRedis = true;
      }

      await options.send(text);

      setMemoryCooldown(fullKey, now());
      if (acquiredInRedis) {
        try {
          await commitRedisCooldown(fullKey);
        } catch (err) {
          onError(err);
        }
      }
      return true;
    } catch (err) {
      if (acquiredInRedis) {
        await releaseRedisLock(fullKey, lockToken).catch(() => {});
      }
      onError(err);
      return false;
    } finally {
      pending.delete(fullKey);
    }
  };
}
