import type { MountedChat } from "./types.js";

export type EmbedGlobalState = {
  activeStorageKeys: Set<string>;
  autoMounted: boolean;
  auto?: MountedChat;
};

const STATE_KEY = Symbol.for("@n2ns/aidesk-embed/state");

export function getGlobalState(): EmbedGlobalState {
  const target = globalThis as Record<PropertyKey, unknown>;
  let state = target[STATE_KEY] as EmbedGlobalState | undefined;
  if (!state) {
    state = { activeStorageKeys: new Set<string>(), autoMounted: false, auto: undefined };
    target[STATE_KEY] = state;
  }
  return state;
}
