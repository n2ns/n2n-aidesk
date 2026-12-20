import assert from "node:assert/strict";
import { test } from "node:test";

// The runtime exports of every public entry point: internal and test-only symbols stay out of them.
test("item 11: the public entry points export only the documented API", async () => {
  const keys = async (entry: string) => Object.keys(await import(`@n2ns/aidesk-telegram/${entry}`)).sort();
  assert.deepEqual(await keys("bot"), ["DEFAULT_TELEGRAM_TIMEOUT_MS", "TelegramApiError", "createTelegramBot", "isPermanentTelegramError"]);
  assert.deepEqual(await keys("agent"), ["telegramAgent"]);
  assert.deepEqual(await keys("customer"), ["telegramCustomer"]);
  assert.deepEqual(await keys("webhook"), ["telegramWebhook"]);
  assert.deepEqual(await keys("alert"), ["telegramAlert"]);
});
