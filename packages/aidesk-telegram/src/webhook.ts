import type { FastifyInstance } from "fastify";
import { chatContext } from "@n2ns/aidesk-core/internal";
import type { TelegramBot } from "./bot.js";
import { TELEGRAM_ROLE, type TelegramAgentRole, type TelegramCustomerRole } from "./roles.js";
import { webhookFor } from "./webhook-plugin.js";

export type TelegramWebhookOptions = {
  bot: TelegramBot;
  // compared with the X-Telegram-Bot-Api-Secret-Token header (set the same secret_token in setWebhook)
  secret: string;
};

// POST /telegram/webhook for whichever Telegram roles a chat has: pass the same webhook to telegramAgent() and
// telegramCustomer(); the first of them registered by chat.fastify mounts it, once per chat and Fastify instance.
// Support-group updates go to the agent role and private-chat updates to the customer role; updates for a role the
// chat does not have are acknowledged and ignored.
export function telegramWebhook({ bot, secret }: TelegramWebhookOptions) {
  // per chat, the Fastify instances (the ones chat.fastify is registered on) that have the route
  const mounted = new WeakMap<object, WeakSet<FastifyInstance>>();
  return {
    routes(chat: object) {
      // skip-override: app is the instance chat.fastify is registered on, shared by both roles' registrations
      return Object.assign(async (app: FastifyInstance) => {
        const apps = mounted.get(chat) ?? new WeakSet<FastifyInstance>();
        mounted.set(chat, apps);
        if (apps.has(app)) return;
        apps.add(app);
        const ctx = chatContext(chat);
        const agent = (ctx.agent as { [TELEGRAM_ROLE]?: TelegramAgentRole } | undefined)?.[TELEGRAM_ROLE];
        const customer = (ctx.customers.get("telegram") as { [TELEGRAM_ROLE]?: TelegramCustomerRole } | undefined)?.[TELEGRAM_ROLE];
        await app.register(webhookFor(chat, {
          bot,
          webhookSecret: secret,
          ...(agent ? { supportChatId: agent.supportChatId, notices: agent.notices } : {}),
          ...(customer ? { botTexts: customer.botTexts } : {}),
        }));
      }, { [Symbol.for("skip-override")]: true });
    },
  };
}

export type TelegramWebhook = ReturnType<typeof telegramWebhook>;
