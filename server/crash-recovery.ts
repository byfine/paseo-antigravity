import { randomUUID } from "node:crypto";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { CRASH_RECOVERY_DEFAULTS, MAX_RECONNECTS_MAX, MAX_RECONNECTS_MIN, type CrashRecoverySettings } from "../shared/settings";
import type { OwnedTransport } from "./transport";
import { SessionReopen, type Opened, type SessionOpen } from "./session-reopen";

export type CrashRecoveryConfig = CrashRecoverySettings;
export interface CrashRecoveryStore {
  ready(): Promise<unknown>;
  get(): CrashRecoveryConfig;
  onChange(listener: (config: CrashRecoveryConfig) => void): () => void;
}
export interface CrashRecoveryOptions {
  enabled?: boolean;
  maxReconnects?: number;
  backoffBaseMs?: number;
  detectTimeoutMs?: number;
  closeTimeoutMs?: number;
  openTimeoutMs?: number;
  abortTimeoutMs?: number;
}
type Phase = "active" | "detecting" | "closing" | "backoff" | "opening" | "validating" | "continuing" | "aborting" | "terminal";
type SessionInput = Extract<ProviderInput, { sessionId: string }>;
type Queued = {
  input: Extract<SessionInput, { type: "session.prompt" | "session.configure" }>;
  dispatch(): Promise<void>;
};
interface Ports {
  transport(id: string): OwnedTransport | undefined;
  pending(id: string): boolean;
  stallBusy(id: string, turnId?: string): boolean;
  invalidateStall(id: string): void;
  send(input: SessionInput): Promise<void>;
  publish(event: ProviderEvent): void;
  reply(event: ProviderEvent): void;
  release(host: string, sdk: string): Promise<boolean>;
  forget(requestId: string): void;
  orphanClose(sdk: string, requestId: string): void;
  restored(host: string, opened: Opened, native: string): boolean;
}
interface Session {
  host: string;
  sdk: string;
  generation: number;
  phase: Phase;
  cache?: SessionReopen;
  initial?: string;
  turn?: string;
  attempts: number;
  continuation?: string;
  timer?: ReturnType<typeof setTimeout>;
  held: ProviderEvent[];
  heldBytes: number;
  failure?: string;
  unsafe?: boolean;
  opened?: Opened;
  config?: Extract<ProviderEvent, { type: "session.config" }>["config"];
  permissions: Map<string, string>;
  queue: Queued[];
  configuring?: { id: string; requestId: string; mode?: string | null };
  closes: string[];
  operation?: { id: string; open: boolean };
  cleanup?: Promise<boolean>;
  registered: boolean;
  quarantined?: boolean;
}
const retiredLimit = 1024;
const continuation = "[System Crash Recovery] The previous CLI process exited unexpectedly. Resume only unfinished work. First verify existing tool results, files and current state. Never repeat completed writes, commands or external actions. Ask before any uncertain side effect. If everything is complete, report the result directly. Continue in the same language as the conversation.";
const unavailable = "Antigravity is reconnecting or has stopped. The message was not resent.";
const isFailedTurn = (e: ProviderEvent) => e.type === "session.turn" && e.state === "failed";

/** One lifecycle owner per host session. Only IDs survive retirement; no old
 * operation can address a successor by looking up its host ID at completion. */
export class CrashRecovery {
  private sessions = new Map<string, Session>();
  private routes = new Map<string, Session>();
  private operations = new Map<string, Session>();
  private orphans = new Set<string>();
  // Tombstones retain only the host ID and whether cleanup was uncertain.
  private retired = new Map<string, boolean>();
  private readonly prefix = `agy-reconnect:${randomUUID()}:`;
  private sequence = 0;
  private readonly unsubscribe?: () => void;
  private detecting = new WeakMap<Session, OwnedTransport>();
  constructor(private readonly ports: Ports, private readonly options: CrashRecoveryOptions,
    private readonly store?: CrashRecoveryStore) {
    this.unsubscribe = store?.onChange(() => {
      for (const s of this.sessions.values()) {
        if (this.limit()) continue;
        s.cache = undefined;
        if (s.phase !== "active" && s.phase !== "terminal") this.abort(s);
      }
    });
  }
  private limit() {
    const cfg = this.store?.get() ?? this.options;
    const max = cfg.maxReconnects ?? CRASH_RECOVERY_DEFAULTS.maxReconnects;
    return cfg.enabled === true && Number.isInteger(max) && max >= MAX_RECONNECTS_MIN && max <= MAX_RECONNECTS_MAX ? max : 0;
  }
  private id() { return this.prefix + ++this.sequence; }
  internal(id: string) { return id.startsWith(this.prefix); }
  private phase(s: Session, phase: Phase) {
    clearTimeout(s.timer);
    if (s.phase === "detecting") this.detecting.delete(s);
    s.phase = phase;
    console.log("[antigravity:crash-recovery]", JSON.stringify({ phase, generation: s.generation, attempt: s.attempts }));
  }
  private timer(s: Session, ms: number, run: () => void) {
    clearTimeout(s.timer);
    s.timer = setTimeout(run, ms);
    s.timer.unref();
  }
  private notice(s: Session, phase: string, title: string) {
    this.ports.reply({ type: "session.notice", sessionId: s.host, notice: {
      id: `antigravity-crash-${phase}`, severity: phase === "continuing" ? "info" : "warning", title,
    } });
  }
  sdk(host: string) { return this.sessions.get(host)?.sdk ?? host; }
  host(sdk: string) {
    const s = this.routes.get(sdk);
    if (s) return s.host;
    if (!this.internal(sdk) && !this.sessions.has(sdk) && !this.retired.has(sdk)) return sdk;
  }
  liveHost(sdk: string) {
    const s = this.routes.get(sdk);
    if (!s) return this.host(sdk);
    if (s.phase === "active" || s.phase === "opening" || this.validating(s)) return s.host;
  }
  acceptsConnector(host: string, sdk: string) {
    const s = this.sessions.get(host);
    return s ? s.sdk === sdk && (s.phase === "active" || s.phase === "opening")
      : !this.internal(sdk) && !this.retired.has(host);
  }
  confirmHostMode(sdk: string, mode: string | null) {
    this.routes.get(sdk)?.cache?.confirmHostMode(mode);
  }
  private rememberOrphan(sdk: string) {
    this.orphans.add(sdk);
    if (this.orphans.size > retiredLimit) this.orphans.delete(this.orphans.values().next().value!);
  }
  private drop(s: Session) {
    clearTimeout(s.timer);
    s.cache = undefined;
    this.routes.delete(s.sdk);
    this.sessions.delete(s.host);
    if (s.initial) this.operations.delete(s.initial);
  }
  private begin(input: SessionOpen) {
    if (this.sessions.has(input.sessionId) || this.retired.get(input.sessionId))
      throw new Error(`Session already exists: ${input.sessionId}`);
    this.retired.delete(input.sessionId);
    if (!this.limit() || input.config.persist !== true) return;
    const s: Session = {
      host: input.sessionId, sdk: input.sessionId, generation: 0, phase: "active",
      cache: new SessionReopen(input), initial: input.requestId, attempts: 0, registered: false,
      held: [], heldBytes: 0, permissions: new Map(), queue: [], closes: [],
    };
    this.sessions.set(s.host, s);
    this.routes.set(s.sdk, s);
    this.operations.set(input.requestId, s);
  }
  rejected(requestId: string) {
    const s = this.operations.get(requestId);
    if (s?.initial === requestId) this.drop(s);
  }
  private fail(input: Queued["input"]) {
    const error = { message: unavailable };
    this.ports.reply(input.type === "session.prompt" ? { type: "session.prompt_result", sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId, result: { type: "failed", error } } :
      { type: "request.failed", requestId: input.requestId, error });
  }
  /** Called once after reserving the host request ID. A held dispatcher never
   * re-enters admission and does not wait behind the internal proxy opener. */
  admit(input: SessionInput, dispatch: () => Promise<void>): Promise<void> | undefined {
    if (this.internal(input.sessionId)) throw new Error("Unknown session.");
    if (input.type === "session.open") { this.begin(input); return; }
    if (this.retired.has(input.sessionId)) {
      if (input.type !== "session.close") throw new Error("Session is closed.");
      this.complete(input.requestId);
      return Promise.resolve();
    }
    const s = this.sessions.get(input.sessionId);
    if (!s) return;
    if (s.phase === "active") {
      if (input.type === "session.close") s.cache = undefined;
      if (input.type === "session.permission" && s.generation && !s.permissions.has(input.permissionId))
        throw new Error("Permission no longer belongs to this session.");
      return;
    }
    if (input.type === "session.close") {
      s.closes.push(input.requestId);
      this.abort(s, true);
    } else if (input.type === "session.interrupt") {
      this.abort(s, true);
      this.complete(input.requestId);
    } else if (input.type === "session.permission" && s.phase === "validating" && s.permissions.has(input.permissionId)) {
      s.unsafe = true;
      return;
    } else if (input.type === "session.prompt" || input.type === "session.configure") {
      if (input.type === "session.prompt") {
        if (s.queue.some(q => q.input.type === "session.prompt" && q.input.prompt.clientMessageId === input.prompt.clientMessageId))
          throw new Error("Client message ID is already in use.");
        if (input.prompt.delivery === "steer") s.unsafe = true;
      }
      if (s.phase === "aborting" || s.queue.length >= 9 || (input.type === "session.prompt"
          ? input.prompt.delivery === "steer" || s.queue.some(q => q.input.type === "session.prompt")
          : s.queue.filter(q => q.input.type === "session.configure").length >= 8)) this.fail(input);
      else {
        s.queue.push({ input, dispatch });
        if (input.type === "session.prompt" && s.phase === "backoff") this.open(s);
      }
    } else throw new Error("Session is not available during reconnect.");
    return Promise.resolve();
  }
  toSdk(input: SessionInput): SessionInput {
    const s = this.sessions.get(input.sessionId);
    if (!s?.generation) return input;
    if (input.type === "session.configure" && s.configuring)
      return { ...input, sessionId: s.sdk, requestId: s.configuring.id };
    if (input.type === "session.permission") {
      const permissionId = s.permissions.get(input.permissionId);
      if (!permissionId) throw new Error("Stale permission.");
      return { ...input, sessionId: s.sdk, permissionId };
    }
    return { ...input, sessionId: s.sdk };
  }
  private map(s: Session, event: ProviderEvent): ProviderEvent {
    if (!s.generation || !("sessionId" in event)) return event;
    const sessionId = s.host;
    if (event.type === "session.permission") {
      for (const [old, native] of s.permissions)
        if (native === event.request.id) s.permissions.delete(old);
      const id = this.id();
      s.permissions.set(id, event.request.id);
      return { ...event, sessionId, request: { ...event.request, id } };
    }
    if (event.type === "session.permission_resolved") {
      for (const [id, native] of s.permissions) if (native === event.permissionId) {
        s.permissions.delete(id);
        return { ...event, sessionId, permissionId: id };
      }
    }
    if (event.type === "timeline.item") {
      const item = event.item;
      if ((item.type === "assistant_message" || item.type === "reasoning" || item.type === "user_message") &&
          !("messageId" in item && item.messageId) && !("clientMessageId" in item && item.clientMessageId) &&
          /^(agent_message_chunk|agent_thought_chunk|user_message_chunk):\d+$/.test(item.id))
        return { ...event, sessionId, item: { ...item, id: `reconnect:${s.generation}:${item.id}` } };
    }
    return { ...event, sessionId };
  }
  /** Consume only receipts owned by this coordinator. SDK turn IDs are never rewritten. */
  route(event: ProviderEvent): ProviderEvent | undefined {
    if (event.type === "session.ready" && this.orphans.delete(event.sessionId)) {
      this.ports.orphanClose(event.sessionId, this.id());
      return;
    }
    if ((event.type === "request.completed" || event.type === "request.failed" || event.type === "session.ready") &&
        typeof event.requestId === "string") {
      const s = this.operations.get(event.requestId);
      if (s?.configuring && s.configuring.id === event.requestId) {
        this.configured(s, event.type === "request.completed");
        return;
      }
      if (s && s.initial === event.requestId && (event.type !== "session.ready" || event.sessionId === s.sdk)) {
        if (event.type === "request.failed") this.drop(s);
        else if (event.type === "session.ready") {
          this.operations.delete(event.requestId);
          s.initial = undefined;
          s.registered = true;
        }
      } else if (this.internal(event.requestId)) {
        if (s && (event.type !== "session.ready" || event.sessionId === s.sdk)) this.settled(s, event.type);
        return;
      }
    }
    if (!("sessionId" in event)) return event;
    const s = this.routes.get(event.sessionId);
    if (!s) return this.host(event.sessionId) ? event : undefined;
    if (s.phase === "opening" || this.validating(s)) {
      if (event.type === "session.runtime_failed" || event.type === "session.closed") this.abort(s);
      else if (event.type === "session.opened") s.opened = event;
      else if (event.type !== "session.ready") {
        if (event.type === "session.config") {
          if (s.phase === "opening") s.config = event.config;
          else s.unsafe = true;
        }
        if (event.type === "session.permission") s.unsafe = true;
        // Bound snapshots as well as the event count. Never log serialized content.
        s.heldBytes += Buffer.byteLength(JSON.stringify(event));
        if (s.held.length >= 256 || s.heldBytes > 16 * 1024 * 1024) this.abort(s);
        else s.held.push(this.map(s, event));
      }
      return;
    }
    if (s.phase !== "active" && s.phase !== "detecting") return;
    const e = this.map(s, event);
    if (e.type === "session.opened" && !s.cache?.confirm(e)) s.cache = undefined;
    if (e.type === "session.config") s.cache?.commit(e.config);
    if (e.type === "session.prompt_result") {
      if (e.clientMessageId === s.continuation) {
        s.continuation = undefined;
        if (e.result.type !== "turn") this.notice(s, "manual", "Continuation was not accepted. Check the session before continuing manually.");
        return;
      }
      if (e.result.type === "turn") s.attempts = 0;
    }
    if (e.type === "session.turn" && e.state === "started") s.turn = e.turnId;
    if (e.type === "session.runtime_failed" || (e.type === "session.turn" && e.state === "failed" && e.turnId === s.turn)) {
      if (this.detect(s, e)) return;
    }
    if (e.type === "session.closed") {
      if (s.phase === "detecting") this.passThrough(s);
      this.drop(s);
    } else if (e.type === "session.runtime_failed") s.cache = undefined;
    else if (e.type === "session.turn" && e.turnId === s.turn && e.state !== "started") {
      if (s.phase === "detecting") this.passThrough(s);
      s.turn = undefined;
      if (e.state === "completed") s.attempts = 0;
    }
    return e;
  }
  private detect(s: Session, e: ProviderEvent) {
    const t = this.ports.transport(s.host);
    if (!t || !s.cache || !s.registered || !s.turn || !this.limit()) return false;
    const evidence = t.crashEligibility();
    if (s.phase === "detecting" && this.detecting.get(s) !== t) {
      this.passThrough(s);
      return false;
    }
    if (s.phase === "active") {
      if (!evidence.failureKind || evidence.vetoed || evidence.intentionalClose ||
          evidence.snapshot.turnId !== s.turn || evidence.snapshot.nativeSessionId !== s.cache.nativeSessionId ||
          this.ports.pending(s.host) || this.ports.stallBusy(s.host, s.turn)) return false;
      s.unsafe = false;
      s.failure = evidence.failureMessage;
      this.phase(s, "detecting");
      this.detecting.set(s, t);
      this.timer(s, this.options.detectTimeoutMs ?? 1500, () => this.passThrough(s));
      void t.finished.then(() => { if (s.phase === "detecting" && t === this.ports.transport(s.host)) this.pair(s, t); });
    }
    if (!s.held.some(held => held.type === e.type)) s.held.push(e);
    this.pair(s, t);
    return true;
  }
  private passThrough(s: Session) {
    this.phase(s, "active");
    const events = s.held.splice(0);
    if (events.some(isFailedTurn)) s.turn = undefined;
    if (events.some(e => e.type === "session.runtime_failed")) s.cache = undefined;
    for (const event of events) this.ports.publish(event);
    for (const q of s.queue.splice(0)) this.fail(q.input);
  }
  private pair(s: Session, t: OwnedTransport) {
    if (s.held.length !== 2) return;
    const evidence = t.crashEligibility();
    if (!evidence.candidate && !evidence.vetoed && evidence.failureKind === "pipe") return;
    if (!evidence.reconnect || evidence.snapshot.turnId !== s.turn || this.ports.stallBusy(s.host, s.turn)) {
      this.passThrough(s);
      return;
    }
    s.held.length = 0;
    s.failure = evidence.failureMessage;
    s.unsafe ||= !evidence.autoContinue;
    this.ports.invalidateStall(s.host);
    this.phase(s, "closing");
    if (!s.cache?.modeAuthorized || s.attempts >= this.limit()) { this.abort(s); return; }
    this.timer(s, this.options.closeTimeoutMs ?? 8000, () => this.timeout(s));
    this.notice(s, "reconnecting", "Antigravity exited unexpectedly. Reconnecting to the same saved session without resending your message.");
    if (s.phase === "closing") this.closeRuntime(s);
  }
  private submit(s: Session, input: SessionOpen | Extract<ProviderInput, { type: "session.close" }>) {
    const id = input.requestId;
    s.operation = { id, open: input.type === "session.open" };
    this.operations.set(id, s);
    void this.ports.send(input).catch(() => {
      if (this.operations.get(id) === s) this.settled(s, "request.failed");
    });
  }
  private closeRuntime(s: Session) {
    this.submit(s, { type: "session.close", requestId: this.id(), sessionId: s.host });
  }
  private settled(s: Session, result: "request.failed" | "request.completed" | "session.ready") {
    const op = s.operation!;
    if (op.open && result === "request.completed") return; // ready, not admission, establishes SDK ownership
    this.operations.delete(op.id);
    s.operation = undefined;
    if (result === "request.failed") {
      if (op.open) this.rememberOrphan(s.sdk);
      else s.quarantined = true;
      s.registered = false;
      this.abort(s);
      this.cleanup(s);
      return;
    }
    s.registered = op.open;
    if (!op.open) this.cleanup(s);
    else if (s.phase === "aborting") this.closeRuntime(s);
    else this.validate(s);
  }
  private cleanup(s: Session) {
    if (s.cleanup) return;
    s.cleanup = this.ports.release(s.host, s.sdk);
    void s.cleanup.then(ok => {
      if (s.phase === "terminal") return;
      if (!ok) { s.quarantined = true; this.abort(s); }
      if (s.phase === "aborting") { this.finish(s); return; }
      this.phase(s, "backoff");
      const delay = Math.min(30_000, (this.options.backoffBaseMs ?? 2000) * 2 ** s.attempts);
      this.timer(s, s.queue.some(q => q.input.type === "session.prompt") ? 0 : delay, () => this.open(s));
    });
  }
  private open(s: Session) {
    const input = s.cache?.input(this.id());
    if (!input || s.attempts >= this.limit()) { this.abort(s); return; }
    this.routes.delete(s.sdk);
    s.sdk = this.id();
    this.routes.set(s.sdk, s);
    s.generation++;
    s.heldBytes = 0;
    s.attempts++;
    s.cleanup = undefined;
    s.permissions.clear();
    this.phase(s, "opening");
    this.timer(s, this.options.openTimeoutMs ?? 100_000, () => this.timeout(s));
    this.submit(s, input);
  }
  private validate(s: Session) {
    this.phase(s, "validating");
    const opened = s.opened, t = this.ports.transport(s.host);
    if (!opened || !s.cache?.sameSession(opened) || !t?.usable || !this.limit()) { this.abort(s); return; }
    s.unsafe ||= !s.cache.matches(opened, s.config);
    if (!this.ports.restored(s.host, opened, s.cache.nativeSessionId!)) { this.abort(s); return; }
    if (!s.cache.confirm(opened)) s.cache = undefined;
    s.opened = s.config = undefined;
    this.finishValidation(s);
  }
  private finishValidation(s: Session) {
    const t = this.ports.transport(s.host);
    if (!t?.usable || !this.limit()) { this.abort(s); return; }
    const deliver = () => {
      while (s.held.length && this.validating(s)) {
        const event = s.held.shift()!;
        if (event.type === "session.config") s.cache?.commit(event.config);
        this.ports.publish(event);
      }
      return this.validating(s);
    };
    if (!deliver()) return;
    const safe = () => !s.unsafe && !s.queue.length && !!this.limit() && !this.ports.pending(s.host) &&
      t === this.ports.transport(s.host) && t.usable && !t.watch.sawOpeningApproval && t.watch.canContinue("crash");
    if (safe()) {
      this.phase(s, "continuing");
      this.notice(s, "continuing", "Reconnected. Continuing unfinished work after checking for completed actions.");
    }
    if (!deliver()) return;
    // SDK send() acknowledges admission, not mutation completion. A prompt
    // cannot run with stale permissions while a queued configure is unsettled.
    const index = s.queue.findIndex(q => q.input.type === "session.configure");
    if (index >= 0) {
      const [q] = s.queue.splice(index, 1);
      if (q.input.type !== "session.configure") return;
      s.unsafe = true;
      s.phase = "validating";
      const id = this.id();
      s.configuring = { id, requestId: q.input.requestId, mode: q.input.changes.mode };
      this.operations.set(id, s);
      this.timer(s, this.options.openTimeoutMs ?? 100_000, () => this.timeout(s));
      void q.dispatch().catch(() => { if (s.configuring?.id === id) this.configured(s, false); });
      return;
    }
    this.endTurn(s, true);
    if (!deliver()) return;
    if (!safe()) {
      this.notice(s, "manual", "Reconnected without automatic continuation. Verify command results, files and pending approvals before continuing manually.");
      if (!deliver()) return;
      this.phase(s, "active");
      this.flush(s);
      return;
    }
    this.phase(s, "active");
    const clientMessageId = s.continuation = this.id();
    void this.ports.send({ type: "session.prompt", sessionId: s.host, prompt: {
      clientMessageId, delivery: "auto", input: { type: "message", content: [{ type: "text", text: continuation }] },
    } }).catch(() => {
      if (s.continuation !== clientMessageId || !this.routes.has(s.sdk)) return;
      s.continuation = undefined;
      this.notice(s, "manual", "Automatic continuation failed. Check the session before continuing manually.");
    });
  }
  private configured(s: Session, ok: boolean) {
    const { id, requestId, mode } = s.configuring!;
    if (ok && mode !== undefined) s.cache?.confirmHostMode(mode);
    this.operations.delete(id);
    s.configuring = undefined;
    if (ok) this.complete(requestId);
    else this.ports.reply({ type: "request.failed", requestId, error: { message: "Configuration was not confirmed after reconnect." } });
    if (s.phase !== "validating") return;
    if (!ok) { this.abort(s); return; }
    this.finishValidation(s);
  }
  private validating(s: Session) { return s.phase === "validating" || s.phase === "continuing"; }
  private flush(s: Session) {
    const queued = s.queue.splice(0).sort((a, b) => Number(a.input.type === "session.prompt") - Number(b.input.type === "session.prompt"));
    for (const q of queued) void q.dispatch().catch(() => this.fail(q.input));
  }
  private complete(requestId: string) { this.ports.reply({ type: "request.completed", requestId }); }
  private endTurn(s: Session, canceled: boolean) {
    const turnId = s.turn;
    if (!turnId) return;
    s.turn = undefined;
    const base = { type: "session.turn", sessionId: s.host, turnId } as const;
    if (canceled) this.ports.publish({ ...base, state: "canceled" });
    else {
      this.ports.publish({ ...base, state: "failed", error: { message: s.failure ?? "Antigravity exited unexpectedly." } });
      this.notice(s, "failed", "Could not safely reconnect. Check the CLI and reopen the saved session manually.");
    }
  }
  private timeout(s: Session) {
    s.quarantined = true;
    this.abort(s);
  }
  private abort(s: Session, canceled = false) {
    if (s.phase === "terminal" || s.phase === "aborting") return;
    s.failure ??= this.ports.transport(s.host)?.crashEligibility().failureMessage;
    this.phase(s, "aborting");
    s.cache = s.opened = s.config = undefined;
    s.held.length = 0;
    this.timer(s, this.options.abortTimeoutMs ?? 8000, () => {
      s.quarantined = true;
      void this.ports.release(s.host, s.sdk);
      this.finish(s);
    });
    this.endTurn(s, canceled);
    if (s.configuring) this.configured(s, false);
    for (const q of s.queue.splice(0)) this.fail(q.input);
    this.ports.invalidateStall(s.host);
    if (s.operation) {
      // Abort the owned process/proxy, never start a second SDK lifecycle operation.
      void this.ports.release(s.host, s.sdk);
    } else if (s.registered) this.closeRuntime(s);
    else if (s.cleanup) void s.cleanup.then(() => this.finish(s));
    else this.cleanup(s);
  }
  private finish(s: Session) {
    if (s.phase === "terminal") return;
    this.phase(s, "terminal");
    if (s.operation) {
      if (s.operation.open) this.rememberOrphan(s.sdk);
      this.ports.forget(s.operation.id);
      this.operations.delete(s.operation.id);
      s.operation = undefined;
    }
    this.drop(s);
    s.cleanup = undefined;
    s.permissions.clear();
    this.retired.set(s.host, !!s.quarantined);
    if (this.retired.size > retiredLimit) this.retired.delete(this.retired.keys().next().value!);
    this.ports.publish({ type: "session.closed", sessionId: s.host });
    for (const id of s.closes.splice(0)) this.complete(id);
  }
  close() {
    this.unsubscribe?.();
    for (const s of this.sessions.values()) {
      clearTimeout(s.timer);
      s.phase = "terminal";
      s.cache = s.opened = s.config = undefined;
      s.queue.length = s.held.length = 0;
    }
    this.sessions.clear();
    this.routes.clear();
    this.operations.clear();
    this.orphans.clear();
    this.retired.clear();
  }
}
