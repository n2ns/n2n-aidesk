// Minimal TurnPlugin, HandoffPlugin, and in-memory AgentChannel example for @n2ns/chat-core.
// Typechecked with: npm run build && npm run typecheck

import { createChat, createOpenAiClient } from "@n2ns/chat-core";
import type {
  AgentChannel,
  ChatRedis,
  CoreChatSettings,
  HandoffPlugin,
  Role,
  TurnPlugin,
} from "@n2ns/chat-core";

const SETTINGS: CoreChatSettings = {
  ipDaily: 100,
  sessionDaily: 100,
  messageMinute: 10,
  handoffMinute: 5,
  idleMinutes: 30,
};

const SPEAKERS: Record<Role, string> = {
  user: "Customer",
  assistant: "AI",
  agent: "Agent",
};

export const minimalTurnPlugin: TurnPlugin = {
  locales: ["en"],
  settings: async () => SETTINGS,
  languageOf: (_text, siteLocale) => siteLocale,
  askedForPlace: () => false,
  formatStored: (content, place) =>
    place ? `${content}\nhttps://www.google.com/maps?q=${place.latitude},${place.longitude}` : content,
  text: {
    connecting: { en: "Connecting you to a human agent." },
    askContact: { en: "Could you share a phone number or handle so our team can reach you?" },
    withoutHandoffAnnouncement: (text) => text,
  },
  rateLimit: { prefix: "example:chat:", timezoneOffsetMs: 0 },
  limitNotice: (_locale, rejection) => ({
    code: "chat_rate_limit",
    message: rejection.window === "minute"
      ? "You are sending messages too quickly. Please wait a moment and try again."
      : "You have reached today's AI chat limit. Please try again tomorrow.",
  }),
  contact: {},
  // Return { result, userMessageId } here to short-circuit without calling the model; store the messages through
  // turn.store and include userMessageId so external handoff() summaries are not forwarded twice.
  beforeModel: async () => ({ state: null }),
  keepsPendingAction: () => false,
  modelRequest: async () => ({
    system: "You are a concise, helpful customer support assistant.",
    handoffTool: "transfer_to_human",
    tools: [
      {
        name: "transfer_to_human",
        description: "Transfer the conversation to a human support agent.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
  }),
  selectCalls: (_state, calls) => calls,
  finalize: async (turn, _state, draft) => ({
    text: draft.text.trim() || (draft.handoff ? minimalTurnPlugin.text.connecting[turn.language] ?? "" : ""),
    status: "complete",
    handoff: draft.handoff,
  }),
  failureNote: () => "AI reply generation failed",
};

export const minimalHandoffPlugin: HandoffPlugin = {
  handoffLabel: async (_history, _note, label) => label ?? null,
  staff: {
    languageName: { en: "English" },
    historyLine: (role, content) => `${SPEAKERS[role]}: ${content}`,
    client: () => "Web",
    heading: () => "Support",
    source: { button: "Requested by visitor", system: "Escalated by AI", customerRequest: "Customer request" },
    replyHint: "Reply in this thread to respond to the customer.",
    contact: (contact) => `Contact: ${contact}`,
    label: (label) => `Topic: ${label}`,
    noteHasLabel: (note, label) => note.includes(label),
    history: "Conversation history:",
    noHistory: "(no messages yet)",
    customer: (text) => `Customer: ${text}`,
    customerLocation: (place) => `Customer shared location: ${place.latitude}, ${place.longitude}`,
    presence: {
      left: "Customer left the page. Replies are saved for their next visit.",
      back: "Customer returned to the page.",
      notThere: "Customer is currently offline. Replies are saved.",
      idle: (minutes) => `Returned to AI after ${minutes} minutes of inactivity.`,
    },
  },
};

export function createMemoryChannel(): AgentChannel {
  let seq = 1;
  return {
    maxTitleLength: 128,
    openThread: async () => `thread-${seq++}`,
    renameThread: async () => {},
    post: async () => {},
    postLocation: async () => {},
  };
}

// databasePath: the SQLite file of this chat. redis is optional: without it, rate limits count per process.
export function createMinimalChat(databasePath: string, apiKey: string, redis?: ChatRedis) {
  return createChat({
    databasePath,
    redis,
    llm: createOpenAiClient({
      baseUrl: "https://api.openai.com/v1",
      apiKey,
      model: "gpt-4o-mini",
      maxTokens: 800,
    }),
    turn: minimalTurnPlugin,
    handoff: minimalHandoffPlugin,
    agent: () => createMemoryChannel(),
    onEvent: (event) => {
      if (event.type === "handoff_started") console.log(`handoff ${event.sessionId}`);
    },
  });
}

// With Fastify: await app.register(chat.fastify); without it: await chat.start() ... await chat.stop().
