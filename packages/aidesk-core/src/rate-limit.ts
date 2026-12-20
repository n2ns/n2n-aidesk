import { isIP } from "node:net";
import type { RateLimitOptions, RateLimitRejection } from "./types.js";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_KEYS = 10_000;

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

export type ChatRateOptions = RateLimitOptions;

type Counter = { key: string; limit: number; expires: number };
type CounterEntry = { count: number; expiresAt: number };

function pruneExpired(fallbackCounters: Map<string, CounterEntry>, now: number): number {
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

// Checks all limits and only increments the counters if the request can use all of them.
function reserve(fallbackCounters: Map<string, CounterEntry>, counters: Counter[], now: number): ChatRateRejection | null {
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
  // When the map is full, expired keys go first, then the least recently used ones (the map keeps keys in the order they
  // were last used), so a full map never shuts out new clients.
  if (neededNewKeys > 0 && fallbackCounters.size + neededNewKeys > MAX_KEYS) {
    pruneExpired(fallbackCounters, now);
    const wanted = new Set(counters.map((c) => c.key));
    for (const key of fallbackCounters.keys()) {
      if (fallbackCounters.size + neededNewKeys <= MAX_KEYS) break;
      if (!wanted.has(key)) fallbackCounters.delete(key);
    }
  }
  for (let i = 0; i < counters.length; i++) {
    const { key, expires } = counters[i];
    const entry = fallbackCounters.get(key);
    if (entry && entry.expiresAt > now) {
      entry.count++;
      // the key was used now: it moves to the end of the order
      fallbackCounters.delete(key);
      fallbackCounters.set(key, entry);
    } else {
      fallbackCounters.set(key, { count: 1, expiresAt: i === 0 ? now + expires : expires });
    }
  }
  return null;
}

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

// Rate-limit counters of one Chat, kept in memory.
export function createRateLimiter() {
  const counters = new Map<string, CounterEntry>();

  async function admit(
    { ip, session, action, countDaily }: ChatRateRequest,
    limits: ChatRateLimits,
    options: ChatRateOptions,
    now = Date.now(),
  ): Promise<ChatRateRejection | null> {
    const ipKey = chatRateIp(ip);
    const wanted: Counter[] = [{
      key: `${options.prefix}${action}:ip:${ipKey}`,
      limit: action === "message" ? limits.messageMinute : limits.handoffMinute,
      expires: MINUTE_MS,
    }];
    if (action === "message" && countDaily) {
      const midnight = nextDayBoundary(now, options.timezoneOffsetMs);
      wanted.push(
        { key: `${options.prefix}day:${midnight}:ip:${ipKey}`, limit: limits.ipDaily, expires: midnight },
        { key: `${options.prefix}day:${midnight}:session:${session}`, limit: limits.sessionDaily, expires: midnight },
      );
    }
    return reserve(counters, wanted, now);
  }

  return { admit };
}
