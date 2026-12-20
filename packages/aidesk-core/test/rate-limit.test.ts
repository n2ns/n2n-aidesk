import assert from "node:assert/strict";
import { test } from "node:test";
import { createRateLimiter } from "../dist/rate-limit.js";

test("daily keys filling the counters never shut out new visitors: expired keys go first, then the least recently used", async () => {
  const limiter = createRateLimiter();
  const limits = { ipDaily: 50, sessionDaily: 50, messageMinute: 50, handoffMinute: 5 };
  const options = { prefix: "t:", timezoneOffsetMs: 0 };
  const now = 1_760_000_000_000;
  // an attacker rotates IPv6 /64 networks and session ids: each message adds one minute key and two daily keys that
  // live until midnight
  for (let i = 0; i < 4_000; i++) {
    await limiter.admit({ ip: `2001:db8:${i.toString(16)}::1`, session: `attack-${i}`, action: "message", countDaily: true }, limits, options, now + i);
  }
  assert.equal(
    await limiter.admit({ ip: "203.0.113.7", session: "visitor", action: "message", countDaily: true }, limits, options, now + 5_000),
    null,
    "a new visitor is admitted",
  );
  assert.equal(
    await limiter.admit({ ip: "tg:12345", session: "telegram-visitor", action: "message", countDaily: false }, limits, options, now + 5_001),
    null,
    "a Telegram customer is admitted",
  );
});
