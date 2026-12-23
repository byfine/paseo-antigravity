import { isDeepStrictEqual } from "node:util";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";

export type SessionOpen = Extract<ProviderInput, { type: "session.open" }>;
export type Opened = Extract<ProviderEvent, { type: "session.opened" }>;
type Config = Extract<ProviderEvent, { type: "session.config" }>["config"];

export function nativeId(opened: Opened) {
  const data = opened.persistence?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const id = data.sessionId;
  return typeof id === "string" && id.trim() ? id : undefined;
}

function committed(config: Config) {
  // Setting descriptors are display state, not valid session.open values. Drop
  // absent selections and never merge a removed value back from the first open.
  const settings = Object.fromEntries((config.settings ?? [])
    .filter(s => s.value !== null).map(s => [s.id, s.value]));
  const mode = config.modes.find(m => m.id === config.mode);
  return {
    model: config.model, mode: config.mode, thinkingOption: config.thinkingOption,
    settings: config.settings ? settings : config.providerOptions ?? {},
    providerOptions: { ...config.providerOptions, ...settings },
    unattended: config.modes.some(m => m.id === config.mode && m.isUnattended),
    tier: mode && "permissionTier" in mode ? mode.permissionTier : mode?.colorTier,
  };
}

/** Kept only by the live, opted-in session. No request, timer or orphan owns this cache. */
export class SessionReopen {
  private readonly original: SessionOpen;
  private opened?: Opened;
  private hostMode?: string;
  private config?: ReturnType<typeof committed>;
  constructor(input: SessionOpen) { this.original = structuredClone(input); }

  confirm(event: Opened) {
    if (this.original.config.persist !== true || event.restoration !== "core" || event.parentSessionId ||
        !event.capabilities.includes("session.persistence") || !nativeId(event)) return false;
    if (!this.opened) this.hostMode = this.original.config.mode;
    this.opened = structuredClone(event);
    return true;
  }
  // Only a completed host configure can grant new authority. A wire snapshot
  // may revoke a prior grant, but must never promote itself to an SDK mode.
  confirmHostMode(mode: string | null) { this.hostMode = mode ?? undefined; }
  commit(config: Config) {
    this.config = structuredClone(committed(config));
    if (this.config.mode !== this.hostMode) this.hostMode = undefined;
  }
  private authorized(config: ReturnType<typeof committed>) {
    const { mode, unattended, tier, settings, providerOptions } = config;
    // SDK 0.22 can interpret the generic adapter's legacy toggle as Full
    // access if the saved mode isn't offered on the new connection.
    if (settings.auto_accept === true || providerOptions.auto_accept === true) return false;
    if (mode !== undefined && mode === this.hostMode) return true;
    return !unattended && tier !== "dangerous" &&
      (mode === undefined || mode === "default" || mode === "plan");
  }
  get nativeSessionId() { return this.opened && nativeId(this.opened); }
  get modeAuthorized() { return !!this.config && this.authorized(this.config); }
  input(requestId: string): SessionOpen | undefined {
    if (!this.opened || !this.config || !this.authorized(this.config)) return;
    const { model, mode, thinkingOption, settings, providerOptions } = this.config;
    return structuredClone({
      ...this.original, requestId, history: "skip", persistence: this.opened.persistence,
      config: { ...this.original.config, model, mode, thinkingOption, settings, providerOptions },
    });
  }
  sameSession(event: Opened) {
    return !!this.opened && event.restoration === "core" && !event.parentSessionId &&
      event.cwd === this.opened.cwd && isDeepStrictEqual(event.persistence, this.opened.persistence);
  }
  matches(event: Opened, config?: Config) {
    return this.sameSession(event) && !!config && !!this.config && this.authorized(this.config) &&
      isDeepStrictEqual(new Set(this.opened!.capabilities), new Set(event.capabilities)) &&
      isDeepStrictEqual(this.config, committed(config));
  }
}
