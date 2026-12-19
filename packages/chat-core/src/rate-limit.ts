import { isIP } from "node:net";
import type { ChatRedis, RateLimitOptions, RateLimitRejection } from "./types.js";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_FALLBACK_KEYS = 10_000;

export type ChatRateLimits = {
  ipDaily: number;
  sessionDaily: number;
  messageMinute: number;
  handoffMinute: number;
};

export type ChatRateRequest = {
  ip: string;
  session: string;
  action: "message" | "handoff";
  countDaily: boolean;
};

export type ChatRateRejection = RateLimitRejection;

export type ChatRateStore = ChatRedis;

export type ChatRateOptions = RateLimitOptions;

type Counter = { key: string; limit: number; expires: number };
type FallbackEntry = { count: number; expiresAt: number };

function pruneExpiredFallback(fallbackCounters: Map<string, FallbackEntry>, now: number): number {
  let soonestExpiry = Infinity;
  for (const [key, entry] of fallbackCounters) {
    if (entry.expiresAt <= now) {
      fallbackCounters.delete(key);
    } else if (entry.expiresAt < soonestExpiry) {
      soonestExpiry = entry.expiresAt;
    }
  }
  return soonestExpiry;
}

// In-process equivalent of RESERVE used only while Redis is unavailable or errors.
function reserveFallback(fallbackCounters: Map<string, FallbackEntry>, counters: Counter[], now: number): ChatRateRejection | null {
  let neededNewKeys = 0;
  const seenNew = new Set<string>();
  for (let i = 0; i < counters.length; i++) {
    const { key, limit } = counters[i];
    const entry = fallbackCounters.get(key);
    const active = entry && entry.expiresAt > now ? entry : undefined;
    if (entry && !active) fallbackCounters.delete(key);
    const count = active ? active.count : 0;
    if (count >= limit) {
      const ttl = active ? active.expiresAt - now : 0;
      return {
        window: i === 0 ? "minute" : "day",
        retryAfter: Math.max(1, Math.ceil(ttl / 1000)),
      };
    }
    if (!active && !seenNew.has(key)) {
      seenNew.add(key);
      neededNewKeys++;
    }
  }
  if (neededNewKeys > 0 && fallbackCounters.size + neededNewKeys > MAX_FALLBACK_KEYS) {
    const soonestExpiry = pruneExpiredFallback(fallbackCounters, now);
    if (fallbackCounters.size + neededNewKeys > MAX_FALLBACK_KEYS) {
      const ttl = Number.isFinite(soonestExpiry) ? soonestExpiry - now : MINUTE_MS;
      return {
        window: "minute",
        retryAfter: Math.max(1, Math.ceil(ttl / 1000)),
      };
    }
  }
  for (let i = 0; i < counters.length; i++) {
    const { key, expires } = counters[i];
    const entry = fallbackCounters.get(key);
    if (entry && entry.expiresAt > now) {
      entry.count++;
    } else {
      fallbackCounters.set(key, { count: 1, expiresAt: i === 0 ? now + expires : expires });
    }
  }
  return null;
}

// Check all limits and only increment counters if the request can use all of them.
const RESERVE = `
  for i, key in ipairs(KEYS) do
    local count = tonumber(redis.call('GET', key) or '0')
    if count >= tonumber(ARGV[i * 2 - 1]) then
      return {i, redis.call('PTTL', key)}
    end
  end
  for i, key in ipairs(KEYS) do
    local count = redis.call('INCR', key)
    if count == 1 then
      local expiration = tonumber(ARGV[i * 2])
      if i == 1 then redis.call('PEXPIRE', key, expiration)
      else redis.call('PEXPIREAT', key, expiration) end
    end
  end
  return {0, 0}
`;

export function nextDayBoundary(now: number, timezoneOffsetMs: number) {
  return (Math.floor((now + timezoneOffsetMs) / DAY_MS) + 1) * DAY_MS - timezoneOffsetMs;
}

export function chatRateIp(ip: string) {
  if (isIP(ip) !== 6) return ip;
  const address = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped) return mapped.slice(1).flatMap((word) => {
    const number = Number.parseInt(word, 16);
    return [number >> 8, number & 255];
  }).join(".");

  const [first, last] = address.split("::");
  const head = first ? first.split(":") : [];
  const tail = last ? last.split(":") : [];
  const words = last === undefined ? head : [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
  return `${words.slice(0, 4).join(":")}::/64`;
}

export type ChatRateLimiter = ReturnType<typeof createRateLimiter>;

// Shared counters in Redis when it is configured and reachable; otherwise counters in this process.
export function createRateLimiter(store?: ChatRateStore) {
  const fallbackCounters = new Map<string, FallbackEntry>();
  let lastWarning = 0;

  async function admit(
    { ip, session, action, countDaily }: ChatRateRequest,
    limits: ChatRateLimits,
    options: ChatRateOptions,
    warn: (message: string) => void,
    now = Date.now(),
  ): Promise<ChatRateRejection | null> {
    const ipKey = chatRateIp(ip);
    const counters: Counter[] = [{
      key: `${options.prefix}${action}:ip:${ipKey}`,
      limit: action === "message" ? limits.messageMinute : limits.handoffMinute,
      expires: MINUTE_MS,
    }];
    if (action === "message" && countDaily) {
      const midnight = nextDayBoundary(now, options.timezoneOffsetMs);
      counters.push(
        { key: `${options.prefix}day:${midnight}:ip:${ipKey}`, limit: limits.ipDaily, expires: midnight },
        { key: `${options.prefix}day:${midnight}:session:${session}`, limit: limits.sessionDaily, expires: midnight },
      );
    }

    try {
      if (!store) return reserveFallback(fallbackCounters, counters, now);
      if (!store.isReady) throw new Error("Redis unavailable");
      const [index, ttl] = await store.withCommandOptions({ timeout: 300, rejectInFlight: true }).eval(RESERVE, {
        keys: counters.map(({ key }) => key),
        arguments: counters.flatMap(({ limit, expires }) => [String(limit), String(expires)]),
      }) as [number, number];
      return index ? { window: index === 1 ? "minute" : "day", retryAfter: Math.max(1, Math.ceil(ttl / 1000)) } : null;
    } catch {
      if (now - lastWarning >= MINUTE_MS) {
        lastWarning = now;
        warn("Redis chat rate counters unavailable; using in-process fallback counters");
      }
      return reserveFallback(fallbackCounters, counters, now);
    }
  }

  return { admit };
}
