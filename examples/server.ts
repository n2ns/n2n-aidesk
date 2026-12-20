import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Fastify from "fastify";
import { createChat, type LlmClient, type StreamEvent } from "@n2ns/aidesk-core";
import { createBasicTurnPlugin } from "@n2ns/aidesk-core/helpers";
import { webChannel } from "@n2ns/aidesk-web";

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
  databasePath: string;
  host?: string;
  port?: number;
}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;
  const chat = createChat({
    databasePath: options.databasePath,
    llm: createFakeLlm(),
    turn: createBasicTurnPlugin({
      locales: ["en", "zh"],
      system: "You are a local demo support assistant.",
      handoffTool: false,
    }),
    customers: [webChannel()],
  });

  const html = readFileSync(join(here, "index.html"), "utf8");
  const embedBundle = readFileSync(require.resolve("@n2ns/aidesk-embed/aidesk-embed.js"), "utf8");

  const app = Fastify({ logger: false });
  app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(html));
  app.get("/aidesk-embed.js", async (_req, reply) =>
    reply.type("application/javascript; charset=utf-8").send(embedBundle),
  );
  await app.register(chat.fastify);

  const address = await app.listen({ host, port });
  return {
    address,
    async close() {
      await app.close();
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const databasePath = process.env.DATABASE_PATH;
  if (!databasePath) {
    console.error("Set DATABASE_PATH to a SQLite database file (for example: /tmp/n2n_aidesk_demo.db)");
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 3000);
  const server = await startExampleServer({ databasePath, port });
  console.log(`n2n-aidesk example listening on ${server.address}`);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      void server.close().then(() => process.exit(0));
    });
  }
}
