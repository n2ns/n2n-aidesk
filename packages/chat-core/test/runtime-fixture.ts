import { setChatRuntime } from "../dist/runtime.js";
import type { ChatRuntime } from "../dist/types.js";

// Each test file runs in a separate process. Its sequential tests swap the
// fixture dependencies without replacing the registered runtime object.
export const fixture = {} as ChatRuntime;
export function useFixture(runtime: ChatRuntime) {
  setChatRuntime(Object.assign(fixture, runtime));
}
