# n2n-aidesk architecture

This document lists the decided design. The goal is stated in the [README](../README.md#goal). A change that needs a different design updates this document first.

## Deployment shape

- n2n-aidesk is a standalone service. Each website runs its own copy; nothing is shared between sites.
- One instance per website. It is a single Node.js (TypeScript) process.
- The website's own backend and database are not involved in running it: the site may use any framework, backend language or database.

## Storage

- An embedded SQLite database (Node's built-in `node:sqlite`), one file on the service's local disk, in WAL mode.
- No database server and no Redis are required.
- Every write is its own short transaction; no transaction stays open while waiting for the model or for Telegram.
- Backups use SQLite's online backup, not a copy of the live file.
- The schema is created and upgraded by the service at start-up.

## Concurrency

- Requests of one conversation run one at a time through an in-process queue per conversation.
- Different conversations run in parallel; model and Telegram calls are asynchronous.
- A configurable limit caps concurrent model requests; requests above it wait.
- Agent replies to visitors are delivered by an in-process background task, in order per conversation.
- Rate-limit counters are kept in memory.

## Website integration

- The service serves the chat window itself. A site adds one tag: `<script src="https://<service>/widget.js" defer></script>`. The window runs inside a Shadow DOM, so it works on any page and the page's styles do not affect it.
- React sites may also use the React component of the chat window.
- Action buttons are defined in the service configuration (name, label and the message sent when pressed, per language). A tool result that names an action shows that button under the reply.
- The service refuses, with HTTP 403, a chat request whose `Origin` header is not one of the site origins listed in its configuration; a request without an `Origin` header is not checked.

## Site business logic

- The site's business logic and data stay on the site. The service reaches them as tools the AI can call.
- Primary: the site exposes an MCP server; the service is an MCP client and discovers the site's tools from it.
- Fallback for sites without MCP: HTTP endpoints described by an OpenAPI document, which the service turns into tools.
- Requests from the service to the site are authenticated with a shared secret set in both configurations.
- Every tool call carries the conversation context: conversation id, channel, current language and, when the visitor shared one, the location. MCP calls send it in the request's `_meta` (`n2n-aidesk/session`, `n2n-aidesk/channel`, `n2n-aidesk/locale`, `n2n-aidesk/place`); OpenAPI calls send it in the headers `X-N2n-Session`, `X-N2n-Channel`, `X-N2n-Locale`, `X-N2n-Place` (JSON).
- A tool result may carry hints for the service: an action button for the chat window, a note and a topic label for staff when the conversation is handed over, a request to hand the conversation over, and the sentence told to the visitor once that handoff starts (`connecting`; when the visitor is first asked for contact details, it is kept out of this turn's reply and sent after they answer). MCP results carry them in the result's `_meta` (`n2n-aidesk/action`, `n2n-aidesk/staffNote`, `n2n-aidesk/handoffLabel`, `n2n-aidesk/handoff`, `n2n-aidesk/connecting`, and `n2n-aidesk/clearPlace`, which forgets the conversation's shared location); OpenAPI responses in the headers `X-N2n-Action`, `X-N2n-Staff-Note`, `X-N2n-Handoff-Label`, `X-N2n-Handoff`, `X-N2n-Connecting`, `X-N2n-Clear-Place`; the values of `X-N2n-Staff-Note`, `X-N2n-Handoff-Label` and `X-N2n-Connecting` are percent-encoded UTF-8 (as `encodeURIComponent` gives), since a header carries ASCII only. When several tool calls of a turn give the same hint, the last one counts.
- A site may name one of its tools as its settings tool (service configuration `site.settingsTool`). The service reads it once per message, before the rate limits, with the same context, and never offers it to the AI; its result can add instructions to the turn's system prompt and replace the limits and the rate-limit and tool texts of that turn (see [Site settings](./integration.md#site-settings)).
- A site may also name a before-turn and an after-turn tool (`site.beforeTurnTool`, `site.afterTurnTool`), called with the same context and never offered to the AI. The before-turn tool gets each visitor message the AI is to answer, after the settings and the rate limits and before the model, with the reply the visitor saw, the last AI reply, the visitor's site language and the conversation so far; its result either lets the AI answer or answers the turn itself, its hints applying as a tool's, and may set the turn's language (for the reply, the contact question, the connecting text and the later tool calls) when the site knows it better than the message shows. The after-turn tool gets the final reply, whether the turn hands over, the turn's tool calls with their results, the site language and the conversation so far; its result may replace the reply, which then decides the turn's hints and handoff alone; without a reply its hints are merged with the tools'. A failed before-turn call answers with the tool error text; a failed after-turn call fails the turn (a handoff with the failure note for staff, or "unavailable" without a support group). See [Turn tools](./integration.md#turn-tools).
- The description of the AI's handoff tool can be replaced in the configuration (`assistant.handoffToolDescription`).
- The site's knowledge (FAQ entries, plans, opening hours, …) can be published as resources of its MCP server, one per entry. The service reads them at start (every 10 seconds until the first read succeeds, as the site may start later) and every few minutes in the background, and gives each turn, after the site's instructions and before the configured knowledge files, the resources the site pinned and the ones that fit the visitor's message, found by a word search (BM25, Chinese, Japanese, Korean, Khmer, Thai, Lao and Myanmar by pairs of characters) without a model call. A failed read keeps the last resources. See [Site knowledge](./integration.md#site-knowledge).

## Human handoff

- Handoff to a Telegram support group is optional: it runs only when the bot token and group are configured.
- When it is not configured, the chat window has no handoff button and the service never asks for contact details.
- Staff answer in the forum topic the handoff opens and send `/close` to give the conversation back to the AI.
- Optionally, visitors can also chat with the Telegram bot privately; the private chat is a second customer entry point next to the website and uses the same AI, tools and handoff.

## Languages and contact details

- The site's languages are configured. For each language the configuration may add the phrases that announce a handoff, so a reply that says it is connecting a person without calling the handoff tool still hands over.
- When a reply comes back in another language than the conversation's, the service asks the model to translate it before sending. When that does not help, a reply that is mostly in the right language (for example with a command on its own line) is sent as it is; any other is replaced by a handoff where one is possible.
- Phone-number recognition is configured: country calling code, the local trunk prefix, and extra digit sets to read as 0-9 (for example Khmer digits).

## Locations

- A shared location is stored with the visitor's message and passed to tools in the call context; the model sees it as text.
- Whether a message that only shares a location counts toward the daily message limit is configured.

## Conversation records and events

- The service offers a read-only records API (list with filters, one conversation with its messages and token totals), authenticated with an admin token from the configuration, so the site's own admin pages can show conversations.
- The service can send events (conversation started, handoff started, handoff thread changed, handoff closed) to a configured site URL, signed with the shared secret, so the site can link conversations to its own records and notify its staff.

## Configuration

- One configuration file per instance: listen address, site origins, model provider and key, the AI's instructions and knowledge, the site's MCP server (and how often its knowledge is read and how many entries a turn gets) or OpenAPI document and its shared secret, the optional Telegram bot, group and private chats, languages and handoff phrases, phone-number rules, location limit rule, action buttons, the admin token for the records API, and the events URL.

## Packaging

- Releases are published on npm as `@n2ns/aidesk-service`: compiled code, installed by version with `npm install` and started with `node`, without a build step on the server.
