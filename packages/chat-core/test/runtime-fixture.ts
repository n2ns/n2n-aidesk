// Test-only compatibility layer: one Chat per test process, on a temporary SQLite database, whose dependencies
// delegate to a swappable fixture, plus runAiTurn bound to that Chat.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { createChat } from "../dist/chat.js";
import { chatContext } from "../dist/internal.js";

type Runtime = { redis?: any; llm: any; turn: any; handoff: any; channel?: any };

export const fixture = {} as Runtime;
const delegate = (key: keyof Runtime) => new Proxy({}, {
  get: (_target, prop) => {
    const value = (fixture[key] as any)?.[prop];
    return typeof value === "function" ? value.bind(fixture[key]) : value;
  },
});

const dir = mkdtempSync(join(tmpdir(), "n2n-chat-test-"));
after(async () => {
  await chat.stop();
  rmSync(dir, { recursive: true, force: true });
});

export const chat = createChat({
  databasePath: join(dir, "chat.db"),
  redis: delegate("redis") as any,
  llm: delegate("llm") as any,
  turn: delegate("turn") as any,
  handoff: delegate("handoff") as any,
  agent: () => delegate("channel") as any,
});
export const ctx = chatContext(chat);

export function useFixture(runtime: Runtime) {
  Object.assign(fixture, runtime);
}

export const { runAiTurn } = ctx.turns;
