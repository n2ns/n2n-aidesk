import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Fastify from "fastify";
import pg from "pg";
import { createChat, type LlmClient, type StreamEvent } from "@n2ns/chat-core";
import { createBasicTurnPlugin } from "@n2ns/chat-core/helpers";
import { webChannel } from "@n2ns/chat-web";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Deterministic fake LLM client so the example runs end-to-end without any external API keys.
function createFakeLlm(): LlmClient {
  return {
    model: "demo-fake-llm",
    async stream(request) {
      const lastUser = [...request.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const isZh = /\p{Script=Han}/u.test(lastUser);
      const reply = isZh
        ? `（演示回复）收到您的消息：“${lastUser}”。这是一个使用假 LlmClient 运行的本地端到端示例。`
        : `(Demo reply) Received your message: "${lastUser}". This local end-to-end example uses a fake LlmClient with no API keys required.`;
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text", text: reply };
        yield { type: "usage", prompt: 12, completion: 24 };
      })();
    },
    async json() {
      return { content: "{}", promptTokens: 0, completionTokens: 0 };
    },
  };
}

export async function startExampleServer(options: {
  connectionString: string;
  host?: string;
  port?: number;
}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;
  const db = new pg.Pool({ connectionString: options.connectionString });
  const chat = createChat({
    db,
    llm: createFakeLlm(),
    turn: createBasicTurnPlugin({
      locales: ["en", "zh"],
      system: "You are a local demo support assistant.",
      handoffTool: false,
    }),
    customers: [webChannel()],
  });
  await chat.migrate();

  const html = readFileSync(join(here, "index.html"), "utf8");
  const embedBundle = readFileSync(require.resolve("@n2ns/chat-embed/chat-embed.js"), "utf8");

  const app = Fastify({ logger: false });
  app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(html));
  app.get("/chat-embed.js", async (_req, reply) =>
    reply.type("application/javascript; charset=utf-8").send(embedBundle),
  );
  await app.register(chat.fastify);

  const address = await app.listen({ host, port });
  return {
    address,
    async close() {
      await app.close();
      await db.end();
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("Set DATABASE_URL to a PostgreSQL database (for example: postgres:///n2n_chat_demo?host=/var/run/postgresql)");
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 3000);
  const server = await startExampleServer({ connectionString, port });
  console.log(`n2n-chat example listening on ${server.address}`);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      void server.close().then(() => process.exit(0));
    });
  }
}
