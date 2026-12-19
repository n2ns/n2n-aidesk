// Test-only compatibility layer: one Chat per test process whose dependencies delegate to a swappable fixture,
// plus runAiTurn bound to that Chat.
import { createChat } from "../dist/chat.js";
import { chatContext } from "../dist/internal.js";
import type { ChatDb } from "../dist/types.js";

type Runtime = { db: any; redis?: any; llm: any; turn: any; handoff: any; channel?: any };

export const fixture = {} as Runtime;
const delegate = (key: keyof Runtime) => new Proxy({}, {
  get: (_target, prop) => {
    const value = (fixture[key] as any)?.[prop];
    return typeof value === "function" ? value.bind(fixture[key]) : value;
  },
});
const db = {
  query: (text: string, values?: unknown[]) => fixture.db.query(text, values),
  connect: () => fixture.db.connect(),
} as ChatDb;

export const chat = createChat({
  db,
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
