// Self-contained public types for @n2ns/aidesk-embed (no runtime or devDependency imports).

export type ChatEmbedActionConfig = {
  label: string;
  message?: string;
  className?: string;
  storageFlag?: string;
};

export type ChatEmbedContactInfo = {
  phone?: string;
  telHref?: (phone: string) => string;
};

export type ChatEmbedStrings = {
  open: string;
  openUnread: (count: number) => string;
  close: string;
  title: string;
  sub: string;
  subHuman: string;
  greeting: string;
  placeholder: string;
  send: string;
  typing: string;
  error: string;
  note: string;
  human: string;
  humanJoined: string;
  humanEnded: string;
  agent: string;
  humanError: string;
  humanUnavailable?: string;
  sendLocation?: string;
  myLocation?: string;
  locating?: string;
  locationDenied?: string;
  locationTimeout?: string;
  locationUnavailable?: string;
  locationUnsupported?: string;
};

export type ChatEmbedOptions = {
  apiUrl: string;
  locale?: string;
  strings?: Partial<ChatEmbedStrings>;
  assistantName?: string;
  storageKey?: string;
  onEvent?: (event: string, data?: Record<string, string>) => void;
  contact?: ChatEmbedContactInfo;
  enableLocation?: boolean;
  enableHandoff?: boolean;
  hidden?: boolean;
  actions?: Record<string, ChatEmbedActionConfig>;
  target?: HTMLElement;
  theme?: Record<string, string>;
  css?: string;
  nonce?: string;
};

export type MountedChat = {
  host: HTMLElement;
  shadowRoot: ShadowRoot;
  update(next: Partial<ChatEmbedOptions>): void;
  unmount(): void;
};

export type N2nAideskGlobal = {
  mount(options: ChatEmbedOptions): MountedChat;
  readonly auto?: MountedChat;
};

declare global {
  interface Window {
    N2nAidesk?: N2nAideskGlobal;
  }
}
