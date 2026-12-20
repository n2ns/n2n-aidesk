import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from "fastify";
import { createChat, createOpenAiClient, createPhoneRules, type Chat, type ChatLogger, type CustomerChannel, type LlmClient, type ToolProvider, type TurnPlugin } from "@n2ns/aidesk-core";
import { createBasicTurnPlugin, createCooldownAlert, createDefaultHandoffPlugin, TRANSFER_TO_HUMAN_TOOL } from "@n2ns/aidesk-core/helpers";
import { telegramAlert } from "@n2ns/aidesk-telegram/alert";
import { telegramAgent } from "@n2ns/aidesk-telegram/agent";
import { createTelegramBot } from "@n2ns/aidesk-telegram/bot";
import { telegramCustomer } from "@n2ns/aidesk-telegram/customer";
import { TELEGRAM_MIGRATIONS } from "@n2ns/aidesk-telegram/migrations";
import { telegramWebhook } from "@n2ns/aidesk-telegram/webhook";
import { createMcpToolProvider, loadOpenApiToolProvider, type McpToolProvider } from "@n2ns/aidesk-tools";
import { createOriginGuard, webChannel } from "@n2ns/aidesk-web";
import type { ServiceConfig } from "./config.js";
import { recordsRoutes } from "./records.js";
import { knowledgeQuery, siteKnowledge } from "./site-knowledge.js";
import { siteSettings, siteText, type TurnSettings } from "./site-settings.js";
import { turnHooks } from "./turn-hooks.js";
import { botTexts, modelAlert, perLocale, staffOverrides } from "./texts.js";

export type Service = {
  app: FastifyInstance;
  chat: Chat;
  // stops taking requests, stops the chat (which closes the database) and closes the site connection
  close(): Promise<void>;
};

// What tests replace: the model client and the site's tools.
export type ServiceOverrides = { llm?: LlmClient; toolProvider?: ToolProvider | null; logger?: boolean };

// The system prompt: the instructions, the site's instructions of the turn (from its settings tool), the site's knowledge
// of the turn (from its resources), then each knowledge file.
function systemPrompt(config: ServiceConfig) {
  const read = (path: string) => readFileSync(path, "utf8").trim();
  const instructions = read(config.assistant.instructions);
  const knowledge = config.assistant.knowledge.map(read);
  return (siteInstructions?: string, siteKnowledge?: string) =>
    [instructions, siteInstructions, siteKnowledge, ...knowledge].filter(Boolean).join("\n\n");
}

// The site's tools: its MCP server, or the operations of its OpenAPI document (fetched at start with the secret).
async function siteTools(config: ServiceConfig): Promise<(ToolProvider & { close?(): Promise<void> }) | undefined> {
  const site = config.site;
  if (site?.mcpUrl) return createMcpToolProvider({ url: site.mcpUrl, secret: site.secret });
  if (site?.openApiUrl) return loadOpenApiToolProvider(site.openApiUrl, site.secret);
  return undefined;
}

// Builds the service of one configuration: the chat with its channels and the HTTP app (not listening yet).
export async function createService(config: ServiceConfig, overrides: ServiceOverrides = {}): Promise<Service> {
  const system = systemPrompt(config);
  const tools: (ToolProvider & { close?(): Promise<void> }) | undefined =
    overrides.toolProvider === null ? undefined : overrides.toolProvider ?? await siteTools(config);
  // the settings tool and the turn tools are called by the service, never offered to the model
  const settingsTool = tools ? config.site?.settingsTool : undefined;
  const serviceTools = new Set([config.site?.settingsTool, config.site?.beforeTurnTool, config.site?.afterTurnTool].filter(Boolean));
  const modelTools: ToolProvider | undefined = tools && serviceTools.size
    ? { list: async (signal) => (await tools.list(signal)).filter((tool) => !serviceTools.has(tool.name)), call: (...args) => tools.call(...args) }
    : tools;
  // Session IDs are access credentials. Log route templates only, including on request errors.
  const { trustProxy } = config;
  const app = Fastify({
    trustProxy: typeof trustProxy === "number" ? (_address, hop) => hop < trustProxy : trustProxy,
    logger: overrides.logger === false ? false : {
      serializers: { req: (req: FastifyRequest) => ({ method: req.method, url: req.routeOptions?.url, remoteAddress: req.ip }) },
    },
    // Fastify's default 404 log embeds the raw URL in the message itself.
    logController: new LogController({ disableRequestLogging: (req) => !req.routeOptions?.url }),
  });
  const logger: ChatLogger = { error: (e) => app.log.error(e), warn: (m) => app.log.warn(m) };
  // the site's knowledge: the resources of its MCP server, read in the background from the start on
  const mcp = tools && "readResources" in tools ? tools as McpToolProvider : undefined;
  const knowledge = mcp && config.site?.knowledge
    ? siteKnowledge({ read: (signal) => mcp.readResources(signal), ...config.site.knowledge, warn: (m) => logger.warn(m), info: (m) => app.log.info(m) })
    : undefined;
  const locales = config.languages.map((l) => l.locale);
  const telegram = config.telegram;
  const locationAccuracy = perLocale(config, "locationAccuracy");
  const text = {
    ...Object.fromEntries((["connecting", "askContact", "toolError", "failureNote", "minuteLimit", "dayLimit"] as const)
      .flatMap((key) => {
        const value = perLocale(config, key);
        return value ? [[key, value]] : [];
      })),
    ...(locationAccuracy ? { locationAccuracy } : {}),
  };

  const { utcOffsetMinutes, ...limits } = config.limits;
  const basic = createBasicTurnPlugin({
    system: (input) => system((input.settings as TurnSettings).instructions, knowledge?.section(knowledgeQuery(input))),
    locales,
    settings: tools && settingsTool
      ? siteSettings({ tool: settingsTool, provider: tools, limits, locales, warn: (m) => logger.warn(m) })
      : limits,
    // daily counts restart at the configured midnight
    rateLimit: { timezoneOffsetMs: utcOffsetMinutes * 60_000 },
    text,
    // without a support group there is no handoff: the model gets no handoff tool
    ...(telegram
      ? config.assistant.handoffToolDescription ? { handoffTool: { ...TRANSFER_TO_HUMAN_TOOL, description: config.assistant.handoffToolDescription } } : {}
      : { handoffTool: false as const }),
    // the site's tools called before the model and with its final reply
    ...(tools ? turnHooks({ provider: tools, locales, beforeTurnTool: config.site?.beforeTurnTool, afterTurnTool: config.site?.afterTurnTool }) : {}),
    ...(modelTools ? { toolProvider: modelTools } : {}),
    // the texts the site's settings tool gave for the turn replace the configured ones
    toolError: (input) => siteText(input.settings, input.language, "toolError"),
    ...(config.phone ? { contact: createPhoneRules(config.phone) } : {}),
    // the configured phrases that announce a handoff, per language
    handoffPhrases: Object.fromEntries(config.languages.filter((l) => l.handoffPhrases.length).map((l) => [l.locale, l.handoffPhrases])),
    // a message that shares a location counts toward the daily limit unless the configuration says otherwise
    ...(config.locationCountsTowardDailyLimit ? {} : { countsTowardDailyLimit: ({ place }: { place?: unknown }) => !place }),
  });
  const turn: TurnPlugin = {
    ...basic,
    limitNotice: (locale, rejection, settings) => {
      const message = siteText(settings, locale, rejection.window === "day" ? "dayLimit" : "minuteLimit");
      return message ? { code: "chat_rate_limit", message } : basic.limitNotice(locale, rejection, settings);
    },
    failureNote: (input) => siteText(input.settings, input.language, "failureNote") ?? basic.failureNote(input),
  };

  const customers: ((chat: Chat) => CustomerChannel)[] = [
    webChannel({ maxStreamsPerSession: config.web.maxStreamsPerSession, origins: config.origins }),
  ];
  let agent: Parameters<typeof createChat>[0]["agent"];
  let handoff: Parameters<typeof createChat>[0]["handoff"];
  // model API refusals (key, balance) are told to the alerts chat once a day per reason
  let onHttpError: ((status: number) => void) | undefined;
  if (telegram) {
    const bot = createTelegramBot({ token: telegram.botToken, chatId: telegram.supportChatId });
    const webhook = telegramWebhook({ bot, secret: telegram.webhookSecret });
    agent = telegramAgent({ bot, supportChatId: telegram.supportChatId, webhook, language: telegram.staffLanguage, notices: telegram.notices });
    const base = createDefaultHandoffPlugin({ locale: telegram.staffLanguage });
    handoff = createDefaultHandoffPlugin({
      locale: telegram.staffLanguage,
      staff: staffOverrides(telegram.staffTexts, telegram.staffLanguage, base.staff, locationAccuracy),
    });
    if (telegram.privateChats) customers.push(telegramCustomer({ bot, webhook, texts: botTexts(config) }));
    if (config.alerts) {
      const alert = createCooldownAlert({
        prefix: "model-api:",
        cooldownSeconds: 24 * 60 * 60,
        send: telegramAlert({ bot, chatId: config.alerts.telegramChatId }),
        onError: (err) => logger.error(err),
      });
      const staffLanguage = telegram.staffLanguage;
      onHttpError = (status) => {
        const message = modelAlert(status, staffLanguage);
        if (message) void alert(message.key, message.text).catch((err) => logger.error(err));
      };
    }
  }

  const chat = createChat({
    databasePath: config.databasePath,
    migrations: [TELEGRAM_MIGRATIONS],
    llm: overrides.llm ?? createOpenAiClient({ ...config.model, ...(onHttpError ? { onHttpError } : {}) }),
    turn,
    ...(agent ? { agent, handoff } : {}),
    customers,
    maxConcurrentModelRequests: config.maxConcurrentModelRequests,
    ...(config.site?.eventsUrl ? { siteEvents: { url: config.site.eventsUrl, secret: config.site.secret } } : {}),
    logger,
  });

  const widget = readFileSync(createRequire(import.meta.url).resolve("@n2ns/aidesk-embed/aidesk-embed.js"), "utf8");
  await app.register(cors, { origin: config.origins });
  await app.register(rateLimit, { global: false });
  await app.register(chat.fastify);
  if (knowledge) {
    app.addHook("onReady", async () => knowledge.start());
    app.addHook("onClose", async () => knowledge.stop());
  }
  app.get("/widget.js", async (_request, reply) => reply.type("application/javascript; charset=utf-8").send(widget));
  // what the chat window shows: the handoff and location buttons, the languages and the action buttons
  const windowConfig = {
    enableHandoff: Boolean(telegram),
    enableLocation: config.web.enableLocation,
    locales,
    actions: config.actions,
  };
  app.get("/chat/config", { onRequest: createOriginGuard(config.origins) }, async () => windowConfig);
  // the records API exists only with an admin token
  if (config.adminToken) await app.register(recordsRoutes(chat, config.adminToken));

  return {
    app,
    chat,
    async close() {
      // A keep-alive connection is closed only once it is idle: close the ones that become idle while the requests in
      // flight finish, instead of waiting for their keep-alive timeout.
      const closing = app.close();
      const idle = setInterval(() => app.server.closeIdleConnections(), 100);
      try {
        await closing;
      } finally {
        clearInterval(idle);
      }
      await tools?.close?.();
    },
  };
}
