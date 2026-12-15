import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatWidget } from "../dist/index.js";

const strings = {
  open: "Open support",
  openUnread: (count) => `Open support (${count})`,
  close: "Close support",
  title: "Acme Assistant",
  sub: "Always ready",
  subHuman: "Connected to staff",
  greeting: "Hello from Acme.",
  placeholder: "Ask a question",
  send: "Send message",
  typing: "Typing reply",
  error: "Temporary error",
  note: "Sample disclaimer",
  human: "Human agent",
  humanJoined: "Agent joined",
  humanEnded: "Agent left",
  agent: "Staff",
  humanError: "Cannot reach staff",
  sendLocation: "Share location",
  myLocation: "My pin",
  locating: "Finding pin",
  locationDenied: "Denied",
  locationTimeout: "Timed out",
  locationUnavailable: "Unavailable",
  locationUnsupported: "Unsupported",
};

test("ChatWidget renders strings from props, expected class names, header slot, and optional location", () => {
  const withLocation = renderToStaticMarkup(
    createElement(
      ChatWidget,
      {
        apiUrl: "https://example.invalid/api",
        locale: "en",
        strings,
        storageKey: "acme-chat",
        enableLocation: true,
        actions: { "confirm-order": { label: "Confirm order" } },
      },
      (headerLauncher) => createElement("header", { className: "site-header" }, headerLauncher),
    ),
  );

  for (const text of [
    "Open support",
    "Close support",
    "Acme Assistant",
    "Always ready",
    "Hello from Acme.",
    "Ask a question",
    "Send message",
    "Sample disclaimer",
    "Human agent",
    "Share location",
  ]) {
    assert.ok(withLocation.includes(text), `missing prop string: ${text}`);
  }
  for (const cls of [
    'class="site-header"',
    'class="chat-fab"',
    'class="chat-fab chat-fab-floating"',
    'class="chat-panel"',
    'class="chat-head"',
    'class="chat-log"',
    'class="chat-msg bot"',
    'class="chat-human"',
    'class="chat-x"',
    'class="chat-location"',
    'class="chat-form"',
    'class="chat-send"',
    'class="chat-note"',
  ]) {
    assert.ok(withLocation.includes(cls), `missing class: ${cls}`);
  }

  const withoutLocation = renderToStaticMarkup(
    createElement(ChatWidget, {
      apiUrl: "https://example.invalid/api",
      locale: "en",
      strings,
      enableLocation: false,
    }),
  );
  assert.ok(!withoutLocation.includes('class="chat-location"'), "location button should be omitted when enableLocation is false");

  const css = readFileSync(new URL("../dist/styles.css", import.meta.url), "utf8");
  assert.ok(css.includes(".chat-panel") && css.includes("var(--chat-"), "dist/styles.css should ship widget rules using --chat-* variables");
});
