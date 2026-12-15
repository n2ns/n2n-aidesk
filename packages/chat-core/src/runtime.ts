import type { ChatRuntime } from "./types.js";

// The site's runtime, registered once at startup via setChatRuntime(). The core reads it per call.
let current: ChatRuntime | undefined;

export function setChatRuntime(runtime: ChatRuntime) {
  if (current && current !== runtime) throw new Error("The chat runtime is already registered");
  current = runtime;
}

export function chatRuntime(): ChatRuntime {
  if (!current) throw new Error("The chat runtime is not registered (call setChatRuntime() first)");
  return current;
}
