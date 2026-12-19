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
  connect: () => connectTo(fixture.db),
} as ChatDb;

// Fake databases of the unit tests have no connect(): hand out a client that runs on them and holds no real lock.
function connectTo(target: any) {
  if (typeof target?.connect === "function") return target.connect();
  return Promise.resolve({
    query: async (text: string, values?: unknown[]) =>
      /pg_(try_)?advisory_(un)?lock/.test(text) ? { rows: [{ ok: true, unlocked: true }], rowCount: 1 } : target.query(text, values),
    release() {},
  });
}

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
