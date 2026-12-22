// Contracts shared by the generic chat core and the site plugin / channels built on it.
import type { ChatDatabase } from "./db.js";
import type { ChatStore } from "./store.js";

export type { ChatDatabase, ChatStore };

// Subset of the node-redis client (used by createCooldownAlert of the helpers).
export type ChatRedis = {
  readonly isReady: boolean;
  withCommandOptions(options: { timeout?: number; rejectInFlight?: boolean }): {
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  };
};

// A message of the conversation sent to the model. An assistant message may carry the tool calls it made
// (tool_calls); a "tool" message is the result of one of them (tool_call_id). Plain user and assistant text
// messages need neither field.
export type ChatMessage = {
  role: "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

// A function the model may call. `parameters` is a JSON Schema object, passed to the model unchanged.
export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };

// Context passed to a site tool call so the site knows which conversation and visitor state it belongs to.
export type ToolCallContext = { sessionId: string; channel: string; locale: string; place?: Place };

// Result returned by a site tool call: text for the model plus optional hints for the service.
// connecting: told to the customer when the handoff this turn asks for starts after contact details were asked for
// (FinalReply.connecting), and kept out of this turn's reply. clearPlace: forget the conversation's shared location
// (chat_sessions.shared_location), so later turns and tool calls no longer get it.
export type ToolResult = { text: string; action?: string; staffNote?: string; handoffLabel?: string; handoff?: boolean; connecting?: string; clearPlace?: boolean };

// The site's tools (from its MCP server or OpenAPI document), offered to the model.
export interface ToolProvider {
  list(signal: AbortSignal): Promise<ToolSpec[]>;
  call(name: string, args: unknown, context: ToolCallContext, signal: AbortSignal): Promise<ToolResult>;
}

// One complete tool call as the model sent it; `args` is the raw JSON argument text. `id` is the call's id from the
// provider (set by createOpenAiClient when the stream carries one), which a "tool" message answers with tool_call_id.
export type ToolCall = { id?: string; name: string; args: string };

export type StreamEvent =
  | { type: "text"; text: string }
  // the handoff tool was called (emitted at most once per stream)
  | { type: "handoff" }
  // every other tool call of one finish_reason "tool_calls" batch, in order of first appearance
  | { type: "tools"; calls: ToolCall[] }
  | { type: "usage"; prompt: number; completion: number };

export type ModelRequest = {
  system: string;
  messages: ChatMessage[];
  // omitted or empty: the request carries no tools
  tools?: ToolSpec[];
  // forces this tool (tool_choice)
  forceTool?: string;
  // name of the tool that means "hand the conversation to a person"
  handoffTool?: string;
  // a reply cut at the token limit is an error instead of being kept as far as it goes
  requireComplete?: boolean;
};

export type JsonRequest = {
  system: string;
  user: string;
  maxTokens: number;
  timeoutMs: number;
};

export type JsonReply = { content: string; promptTokens: number; completionTokens: number };

export interface LlmClient {
  readonly model: string;
  // Throws if the provider fails before its first event, so the caller can still answer with an error status.
  stream(request: ModelRequest, signal: AbortSignal): Promise<AsyncGenerator<StreamEvent>>;
  // A non-streamed reply whose content is a JSON object (response_format json_object).
  // An HTTP failure throws an Error carrying the response `status`.
  json(request: JsonRequest, signal: AbortSignal): Promise<JsonReply>;
}

// ---- Site plugin, handoff channel and runtime contracts ------------------------------------------------------------
// Locales are plain strings in the core; a plugin narrows them to its own set at its boundary.

export type Place = { latitude: number; longitude: number; accuracy?: number; timestamp?: number };
export type ChatLogger = { error: (e: unknown) => void; warn: (message: string) => void };

// What onEvent receives, after the change it reports is committed.
export type ChatEvent =
  | { type: "session_created"; sessionId: string; channel: string; locale: string }
  | {
    type: "turn_completed";
    sessionId: string;
    channel: string;
    // reply: the assistant answered; forwarded: the message went to staff; error: the turn failed
    status: "reply" | "forwarded" | "error";
    model: string;
    promptTokens: number;
    completionTokens: number;
    latencyMs: number;
  }
  | { type: "handoff_started"; sessionId: string; channel: string; thread: string; source: string }
  | { type: "handoff_thread_changed"; sessionId: string; channel: string; thread: string }
  | { type: "handoff_closed"; sessionId: string; reason?: "disabled" | "unreachable" }
  | { type: "handback_idle"; sessionId: string; idleMinutes: number }
  | { type: "agent_reply_delivered"; sessionId: string; channel: string; messageId: number }
  | { type: "delivery_failed"; sessionId: string; channel: string; messageId: number; error: string }
  | { type: "rate_limited"; sessionId: string; channel: string; window: "minute" | "day" }
  | { type: "llm_error"; sessionId: string; status?: number }
  // a channel gave up on an inbound update it stored but could not process (for example after 24 h of retries)
  | { type: "inbound_failed"; channel: string; updateId: string; error: string };

export type ChatEventSink = (event: ChatEvent) => void;
export type Role = "user" | "assistant" | "agent";

// The settings the core itself reads; a site's settings object carries these and anything else it needs.
export type CoreChatSettings = {
  ipDaily: number;
  sessionDaily: number;
  messageMinute: number;
  handoffMinute: number;
  idleMinutes: number;
  // Dynamic providers normally persist idleMinutes. A configured default clears an
  // override, while a temporary fallback preserves the last usable result.
  idleMinutesSource?: "configured" | "fallback";
};

export type RateLimitOptions = { prefix: string; timezoneOffsetMs: number };
export type RateLimitRejection = { window: "minute" | "day"; retryAfter: number };
export type LimitNotice = { code: string; message: string };
export type PhoneNormalizer = (raw: string) => { display: string; key: string } | null;
export type ContactRules = {
  normalizePhone?: PhoneNormalizer;
  foldLocalDigits?: (raw: string) => string;
  isPhoneStartToken?: (token: string) => boolean;
};

// The session as the core stores it (core/store.ts keeps the authoritative row type; this is what hooks may rely on).
export type TurnSession = {
  id: string;
  channel?: string;
  locale: string;
  mode: "ai" | "human";
  handoff_thread: string | null;
  shared_location: Place | null;
  draft_version: string | null;
  customer_contact?: string | null;
};

// What one turn knows before the model is asked.
export type TurnInput = {
  session: TurnSession;
  // the storage of the Chat this turn runs in; a hook that answers the turn itself stores messages through it
  store: ChatStore;
  // Available for keyed customer messages. A failed turn can reuse successful site calls on retry.
  toolResult?: (name: string, args: unknown) => { cached?: ToolResult; save(result: ToolResult): void };
  // the model client of the Chat this turn runs in, for plugins that make their own requests (for example tool rounds)
  llm: LlmClient;
  siteLocale: string;
  // the language of the turn; beforeModel may change it (one of the plugin's locales), and the rest of the turn uses it
  language: string;
  // recent server-stored history followed by the current customer message
  messages: ChatMessage[];
  // Optional read-only content of the client request's messages.at(-2) when its role is "assistant" (unset otherwise).
  // Never passed to the model context and never used for contact extraction.
  // Plugins may only use this field to make validation stricter (e.g., rejecting a stale confirmation),
  // never as a basis to authorize or bypass checks.
  readonly clientPreviousReply?: string;
  // the conversation's language before this message, on channels where it follows the messages (Telegram: the stored
  // language, or the customer's app language for a new conversation); unset in the chat window, whose siteLocale is the page's
  readonly sessionLocale?: string;
  lastContent: string;
  // the customer's message as it is stored (with its shared location, see SitePlugin.formatStored)
  stored: string;
  place?: Place;
  // A tool cleared the location. Keep the original message but do not share or store its place again.
  placeCleared?: boolean;
  // Independent of client cancellation: after the lock expires the next turn can already be running.
  lockSignal?: AbortSignal;
  // the newest stored message if it is a complete assistant reply, else null
  previous: string | null;
  settings: CoreChatSettings;
  signal: AbortSignal;
  log: ChatLogger;
};

// action: response header X-Chat-Action for the web widget (e.g. "confirm-order")
export type TurnResult =
  | { kind: "reply"; text: string; action?: string }
  | { kind: "forwarded" }
  | { kind: "error"; statusCode: 409 | 502; error: string };

// The model's draft after its stream ended.
export type ModelDraft = {
  text: string;
  handoff: boolean;
  calls: ToolCall[];
};

// The checked reply of a turn the model answered.
export type FinalReply = {
  text: string;
  // "error": the checks failed; text is then the fallback the customer gets (usually with a handoff)
  status: "complete" | "error";
  handoff: boolean;
  // the language the reply is in, when the checks changed it
  locale?: string;
  // shown to staff with the handoff summary
  note?: string;
  // a label for the handoff topic title (e.g. a site-specific subject or location)
  label?: string;
  // kept with the stored reply (chat_messages.staff_note) and shown to staff on a later handoff
  staffNote?: string;
  // tokens the checks used, added to the model's
  usage?: { prompt: number; completion: number };
  action?: string;
  // store and return the reply even if the customer aborted (e.g. a submitted order)
  keepOnAbort?: boolean;
  // told to the customer once a handoff that first asked for contact details starts, instead of text.connecting
  connecting?: string;
};

// Everything that makes the chat one site's assistant: its knowledge, tools, checks and customer-facing texts.
// A hook that answers a turn itself stores the customer's and its own messages through turn.store.
export interface TurnPlugin {
  // A fixed configuration supersedes overrides left by an earlier dynamic settings tool.
  readonly fixedSettings?: boolean;
  readonly locales: readonly string[];
  // The settings of one turn: read once per customer message and per handoff request, before the rate limits, with its
  // context (the context site tools get). Without a context (the idle handback, outside any turn) it returns the
  // settings that hold between turns. The object may carry more than CoreChatSettings: the same object reaches the turn's
  // hooks (TurnInput.settings, limitNotice).
  settings(context?: ToolCallContext, signal?: AbortSignal): Promise<CoreChatSettings>;
  languageOf(text: string, siteLocale: string): string;
  // true if this reply asked for a place, so a Latin-script answer keeps the session's language
  askedForPlace(reply: string | null): boolean;
  // the stored form of a customer message, with its shared location
  formatStored(content: string, place: Place | undefined, locale: string): string;
  // Optional hook to restore a stored message's content for model context and business logic
  // (e.g., stripping metadata appended by formatStored). Applied to historical messages loaded from
  // storage, never to the current turn's message. Defaults to returning content as-is.
  historyContent?(content: string, role: "user" | "assistant"): string;
  // Optional hook for AI turns (web, Telegram, …) that would count against the client and session daily limits:
  // return false to keep this turn out of them (it still uses the minute allowance).
  // Not called for human-mode messages or replies to an active contact prompt, which never count. Defaults to counting.
  countsTowardDailyLimit?(input: { channel: string; content: string; place?: Place; language: string }): boolean;
  text: {
    connecting: Record<string, string>;
    askContact: Record<string, string>;
    // the reply without its announcement of the handoff (kept as the lead of the contact question); extra: more
    // sentences to take out (the turn's FinalReply.connecting)
    withoutHandoffAnnouncement(text: string, locale: string, extra?: readonly string[]): string;
  };
  rateLimit: RateLimitOptions;
  limitNotice(locale: string, rejection: RateLimitRejection, settings: CoreChatSettings): LimitNotice;
  contact: ContactRules;

  // Answers the turn without the model (or fails it), or returns the state the later hooks of this turn get.
  // When returning a short-circuit result after storing the customer message, include userMessageId so external
  // takeover handling can skip duplicate forwarding if handoff() already posted that message in its summary.
  // withoutModel: the model is not asked; finalize gets an empty draft and gives the reply, which is then handled like
  // a model's (stored, handoff, contact details).
  beforeModel(turn: TurnInput): Promise<{ result: TurnResult; userMessageId?: number } | { state: unknown; withoutModel?: boolean }>;
  // whether storing this turn's customer message keeps chat_sessions.pending_action
  keepsPendingAction(turn: TurnInput, state: unknown): boolean;
  modelRequest(turn: TurnInput, state: unknown): Promise<Omit<ModelRequest, "messages">>;
  // returns the tool calls accepted for this turn; an empty array drops the batch
  selectCalls(state: unknown, calls: ToolCall[]): ToolCall[];
  // userMessageId: the stored customer message of this turn
  finalize(turn: TurnInput, state: unknown, draft: ModelDraft, userMessageId: number): Promise<FinalReply>;
  // the staff note when the turn failed with an exception
  failureNote(turn: TurnInput): string;
}

// Everything staff read in the handoff channel, in the staff's language.
export interface HandoffPlugin {
  // a short label for the topic title, from the conversation and the turn's note/label (e.g. a site-specific subject)
  // context.store is the storage of the Chat the handoff runs in.
  handoffLabel(
    history: { role: Role; content: string }[],
    note: string | undefined,
    label: string | undefined,
    context: { sessionId: string; store: ChatStore },
  ): Promise<string | null>;
  staff: {
    languageName: Record<string, string>;
    historyLine(role: Role, content: string): string;
    client(channel: string | undefined): string;
    heading(channel: string | undefined): string;
    source: { button: string; system: string; customerRequest: string };
    replyHint: string;
    contact(contact: string): string;
    label(label: string): string;
    // true if the note already names this label (then the label line is left out)
    noteHasLabel(note: string, label: string): boolean;
    history: string;
    noHistory: string;
    customer(text: string): string;
    customerLocation(place: Place): string;
    presence: { left: string; back: string; notThere: string; idle(minutes: number): string };
    // posted once in the thread when a staff reply could not be delivered to the customer (default English text)
    deliveryFailed?: string;
  };
}

// A Fastify plugin, typed structurally so the core needs no Fastify dependency.
export type ChatRoutes = (app: any, options?: any) => Promise<void>;

export type ChannelCapabilities = {
  // the core tells the channel when a session is handed to a person, when staff reply and when it goes back to AI,
  // so the channel can post "customer left / is back / is not there" notices in the thread
  presence: boolean;
  // the customer is anonymous, so the core asks for contact details before a handoff
  asksContactBeforeHandoff: boolean;
};

// Where a stored message goes: the session it belongs to (a channel finds its own address for it).
export type DeliveryTarget = { sessionId: string };
export type OutboundMessage = { id: number; content: string };
// sentParts: parts of a long message already sent; onPart records progress so a resend continues after them.
// signal aborts when the outbox gives the call up (after 2 minutes); the row is then retried with backoff.
export type DeliveryProgress = { sentParts: number; onPart(sentParts: number): Promise<void>; signal?: AbortSignal };

// Thrown by CustomerChannel.deliver: permanent when the platform refused for good (any other error is retried).
export class DeliveryError extends Error {
  readonly permanent: boolean;
  readonly retryAfterSeconds?: number;
  constructor(message: string, options: { permanent: boolean; retryAfterSeconds?: number; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DeliveryError";
    this.permanent = options.permanent;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

// Called by the core for sessions of a channel whose capabilities.presence is true.
export interface ChannelPresence {
  // the session was handed to a person (or reopened by a staff reply)
  handedOver(sessionId: string): void;
  // staff replied in human mode
  agentReplied(sessionId: string): Promise<void>;
  // the session went back to AI (closed by staff or handed back when idle); resolves once notices already being
  // posted for it are done, so the core's own notice comes after them
  handedBack(sessionId: string): Promise<void>;
}

// A platform where customers write: stored in chat_sessions.channel as its id ("web", "telegram", …).
export interface CustomerChannel {
  readonly id: string;
  readonly capabilities: ChannelCapabilities;
  // Sends one stored message to the customer.
  // Throws DeliveryError { permanent: true } when the platform refused for good, any other error to retry.
  deliver(target: DeliveryTarget, message: OutboundMessage, progress: DeliveryProgress): Promise<void>;
  readonly presence?: ChannelPresence;
  // registered by chat.fastify
  readonly routes?: ChatRoutes;
  // started by chat.start() and stopped by chat.stop()
  start?(): Promise<void>;
  stop?(): Promise<void>;
  // deletes the channel's own records older than the retention horizon (called by the daily purge)
  purge?(db: ChatDatabase, retentionDays: number): Promise<void>;
}

// The staff desk: where conversations handed to a person go. A thread is the channel's own id, kept as text in
// chat_sessions.handoff_thread.
// Delivery errors: a method that fails because the channel answered that nothing was posted (for example an
// API error response that rejected the request) throws an error with notDelivered: true. Any other error (timeout,
// network failure, or a failure after part of the content was posted) means the outcome is unknown.
export interface AgentChannel {
  // Bind legacy thread IDs before the first sweep, then test whether a thread is still routable.
  prepareThreads?(): void;
  acceptsThread?(thread: string): boolean;
  // Only a definitive rejection because the destination thread is gone permits creating a replacement.
  isThreadMissing?(error: unknown): boolean;
  // Reset progress for a deleted thread and return message IDs still scheduled for separate delivery.
  prepareThreadReplacement?(sessionId: string): ReadonlySet<number>;
  readonly maxTitleLength: number;
  openThread(title: string): Promise<string>;
  renameThread(thread: string, title: string): Promise<void>;
  // Channels that split a replacement summary can resume after the last confirmed part.
  post(thread: string, text: string, progress?: { skipParts: number; onPartSent(parts: number): void }): Promise<void>;
  postLocation(thread: string, place: Place): Promise<void>;
  // registered by chat.fastify
  readonly routes?: ChatRoutes;
  // deletes the channel's own records older than the retention horizon (called by the daily purge)
  purge?(db: ChatDatabase, retentionDays: number): Promise<void>;
}
