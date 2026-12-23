import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { createCrashRecoverySettingsStore, type CrashRecoverySettingsState } from "../server/settings-store.ts";
import { SessionRegistry } from "../server/session-registry.ts";
import type { OwnedTransport } from "../server/transport.ts";
import { CrashRecovery, type CrashRecoveryConfig } from "../server/crash-recovery.ts";

type Options = NonNullable<Parameters<typeof provider>[0]>;
const prompt = (clientMessageId = "first", text = "PRIVATE_PROMPT", delivery: "auto" | "steer" = "auto"): ProviderInput => ({
  type: "session.prompt", sessionId: "s", prompt: { clientMessageId, delivery,
    input: { type: "message", content: [{ type: "text", text }] } },
});
const close = (requestId: string) => ({ type: "session.close", sessionId: "s", requestId } as const);
const configure = (requestId: string) => ({ type: "session.configure", sessionId: "s", requestId, changes: { mode: "plan" } } as const);
const notice = (phase: string) => (e: ProviderEvent) => e.type === "session.notice" && e.notice.id === `antigravity-crash-${phase}`;
const closed = (e: ProviderEvent) => e.type === "session.closed";
const completed = (e: ProviderEvent) => e.type === "session.turn" && e.state === "completed";
const ack = (id: string) => (e: ProviderEvent) => e.type === "request.completed" && e.requestId === id;
const receipt = (id: string) => (e: ProviderEvent) => e.type === "session.prompt_result" && e.clientMessageId === id;

/** The daemon sends interrupt only for a live turn and de-duplicates timeline snapshots by ID. */
class Daemon {
  active?: string;
  events: ProviderEvent[] = [];
  violations: string[] = [];
  snapshots = new Map<string, string>();
  messages: string[] = [];
  constructor(readonly c: ProviderConnection) {
    c.onEvent(e => {
      if ("sessionId" in e && e.sessionId !== "s") this.violations.push("stale route");
      if (e.type === "session.turn") {
        if (e.state === "started") {
          if (this.active) this.violations.push("overlapping turns");
          this.active = e.turnId;
        } else {
          if (this.active !== e.turnId) this.violations.push("duplicate or foreign terminal");
          this.active = undefined;
        }
      }
      if (e.type === "timeline.item" && e.item.type === "assistant_message" && this.snapshots.get(e.item.id) !== e.item.text) {
        this.messages.push(e.item.text);
        this.snapshots.set(e.item.id, e.item.text);
      }
      if (e.type === "request.completed" || e.type === "request.failed") {
        if (e.requestId.startsWith("agy-reconnect:") || this.events.some(old =>
          (old.type === "request.completed" || old.type === "request.failed") && old.requestId === e.requestId))
          this.violations.push("internal or duplicate receipt");
      }
      this.events.push(e);
    });
  }
  stop() {
    assert.ok(this.active, "Stop must remain reachable");
    return this.c.send({ type: "session.interrupt", sessionId: "s", requestId: "stop" });
  }
  async wait(predicate: (e: ProviderEvent) => boolean, from = 0) {
    for (let i = 0; i < 500; i++) {
      const found = this.events.slice(from).find(predicate);
      if (found) return found;
      await sleep(10);
    }
    throw new Error("Timeout: " + this.events.map(e => e.type === "session.notice" ? e.notice.id : e.type).join(","));
  }
  get turns() { return this.events.flatMap(e => e.type === "session.turn" ? [e.state] : []); }
}
function toggle(on = true) {
  let enabled = on;
  const listeners = new Set<(c: CrashRecoveryConfig) => void>();
  const get = () => ({ enabled, maxReconnects: 2 });
  return { listeners, set(value: boolean) { enabled = value; for (const l of listeners) l(get()); },
    store: { get, ready: async () => get(), onChange(l: (c: CrashRecoveryConfig) => void) {
      listeners.add(l); return () => listeners.delete(l);
    } } };
}
async function fixture(t: TestContext, scenario = "normal", options: Options = {}, persist = true, negotiate = true) {
  const root = mkdtempSync(join(tmpdir(), "agy-crash-")), trace = join(root, "wire");
  const logs = t.mock.method(console, "log", () => {});
  const c = await provider({ checkVersion: async () => "1.6.1", closeTimeoutMs: 300, ...options,
    crashRecovery: { enabled: true, backoffBaseMs: 0, ...options.crashRecovery },
  }).connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.configure", "permission", "session.subsession",
    ...(negotiate ? ["session.persistence" as const] : [])], launch: { command: process.execPath,
    args: [fileURLToPath(new URL("./crash-fixture.mjs", import.meta.url))], env: { SCENARIO: scenario, TRACE: trace, HOME: root } } });
  const d = new Daemon(c);
  t.after(async () => {
    await c.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(d.violations, []);
    assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(call => call.arguments)), /PRIVATE_/);
  });
  const open: Extract<ProviderInput, { type: "session.open" }> = { type: "session.open", sessionId: "s", requestId: "open", history: "skip",
    config: { cwd: root, env: { PRIVATE_ENV: "PRIVATE_VALUE" }, systemPrompt: "PRIVATE_INSTRUCTIONS", persist, settings: {},
      mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:4321/mcp/agents?callerAgentId=fixture", headers: { authorization: "PRIVATE_HEADER" } } } } };
  await c.send(open);
  await d.wait(e => e.type === "session.ready");
  const wire = () => readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line) as
    { method: string; prompt?: string; native?: string; mode?: string; proxy?: string });
  return { c, d, open, wire, loads: () => wire().filter(row => row.method === "session/load"),
    prompts: () => wire().filter(row => row.method === "session/prompt").map(row => row.prompt) };
}

test("persistent crash: one terminal per turn, anonymous IDs survive runtime reset, no replay or prompt resend", async t => {
  const { c, d, loads, prompts } = await fixture(t);
  await c.send(prompt());
  await d.wait(completed);
  assert.deepEqual(d.turns, ["started", "canceled", "started", "completed"]);
  assert.deepEqual(d.messages, ["same", "same", "native message"]);
  assert.ok(d.snapshots.has(JSON.stringify(["agent_message_chunk", "native-message"])));
  assert.equal(loads().length, 1);
  assert.equal(loads()[0].native, "native");
  assert.equal(prompts().length, 2);
  assert.match(prompts()[1]!, /Never repeat/);
  assert.doesNotMatch(prompts()[1]!, /PRIVATE_/);
  for (const type of ["session.ready", "session.opened", "session.prompt_result"]) assert.equal(d.events.filter(e => e.type === type).length, 1);
  assert.ok(!d.events.some(e => e.type === "session.runtime_failed" || closed(e)));
  await c.send(close("done"));
  await d.wait(ack("done"));
});

for (const scenario of ["approved", "tool"]) test(`unsafe ${scenario} reconnects but requires manual verification`, async t => {
  const { c, d, prompts, loads } = await fixture(t, scenario);
  await c.send(prompt());
  if (scenario === "approved") {
    const e = await d.wait(e => e.type === "session.permission");
    assert.ok(e.type === "session.permission");
    await c.send({ type: "session.permission", sessionId: "s", permissionId: e.request.id, response: { behavior: "allow" } });
  }
  await d.wait(notice("manual"));
  assert.equal(loads().length, 1);
  assert.equal(prompts().length, 1);
  assert.deepEqual(d.turns, ["started", "canceled"]);
  await c.send(prompt("next", "manual"));
  await d.wait(completed);
});

for (const scenario of ["ended", "turn-only", "background", "steer", "disabled", "nonpersistent", "unnegotiated", "idle"]) {
  test(`no takeover: ${scenario}`, async t => {
    const { c, d, loads, wire } = await fixture(t, scenario, { crashRecovery: { enabled: scenario !== "disabled" } },
      scenario !== "nonpersistent", scenario !== "unnegotiated");
    if (scenario !== "idle") await c.send(prompt());
    if (scenario === "steer") {
      await d.wait(e => e.type === "timeline.item" && e.item.type === "assistant_message");
      await c.send(prompt("steer", "change", "steer"));
      await d.wait(receipt("steer"));
    }
    await d.wait(e => scenario === "turn-only" ? e.type === "session.turn" && e.state === "failed" :
      e.type === "session.runtime_failed" || closed(e));
    assert.ok(!d.events.some(notice("reconnecting")));
    assert.equal(loads().length, 0);
    assert.equal(wire().filter(row => row.method === "session/new").length, 1);
    if (scenario === "idle" && d.events.some(closed)) assert.equal(d.events.filter(closed).length, 1);
  });
}

test("skip does not discard real post-load live output, or emit the internal open", async t => {
  const { c, d } = await fixture(t, "live");
  await c.send(prompt());
  await d.wait(completed);
  assert.ok(d.messages.some(text => text.includes("live after load")));
  assert.ok(!d.messages.some(text => text.includes("PRIVATE_HISTORY")));
  assert.equal(d.events.filter(e => e.type === "session.opened").length, 1);
  assert.equal(d.events.filter(e => e.type === "session.ready").length, 1);
  assert.ok(d.events.filter(e => e.type === "session.config").length >= 2);
});

test("restored permission is forwarded under a fresh ID and blocks continuation", async t => {
  const { c, d, prompts } = await fixture(t, "permission");
  await c.send(prompt());
  const e = await d.wait(e => e.type === "session.permission");
  assert.ok(e.type === "session.permission");
  await d.wait(notice("manual"));
  assert.notEqual(e.request.id, "permission:call");
  const answer = (permissionId: string) => c.send({ type: "session.permission", sessionId: "s", permissionId, response: { behavior: "allow" } });
  await assert.rejects(answer("permission:call"), /Permission/);
  await answer(e.request.id);
  await d.wait(event => event.type === "session.permission_resolved" && event.permissionId === e.request.id);
  await d.wait(event => event.type === "timeline.item" && event.item.type === "assistant_message" && event.item.text.includes("answered"));
  assert.equal(prompts().length, 1);
});

test("budget is charged per reopen, not reset by a crash continuation", async t => {
  const { c, d, prompts, loads } = await fixture(t, "repeat");
  await c.send(prompt());
  await d.wait(closed);
  assert.deepEqual(d.turns, ["started", "canceled", "started", "canceled", "started", "failed"]);
  assert.equal(loads().length, 2);
  assert.equal(prompts().length, 3);
  assert.equal(d.events.filter(closed).length, 1);
  assert.ok(!d.events.some(e => e.type === "session.runtime_failed"));
  const failure = d.events.find(e => e.type === "session.turn" && e.state === "failed");
  assert.ok(failure?.type === "session.turn" && failure.state === "failed");
  assert.match(failure.error?.message ?? "", /exit code 1/);
  await c.send(close("after"));
  await d.wait(ack("after"));
});

test("a new ordinary prompt gets its own budget on the remapped session", async t => {
  const { c, d, loads } = await fixture(t, "normal", { crashRecovery: { maxReconnects: 1 } });
  for (const id of ["one", "two"]) {
    const from = d.events.length;
    await c.send(prompt(id));
    await d.wait(completed, from);
  }
  assert.equal(loads().length, 2);
});

for (const scenario of ["load-error", "hang"]) test(`failed reopen is not retried: ${scenario}`, async t => {
  const { c, d, loads, open } = await fixture(t, scenario, { crashRecovery: { openTimeoutMs: 400, abortTimeoutMs: 500 } });
  await c.send(prompt());
  await d.wait(closed);
  assert.deepEqual(d.turns, ["started", "failed"]);
  assert.equal(loads().length, 1);
  assert.equal(d.events.filter(closed).length, 1);
  assert.ok(!d.events.some(e => e.type === "session.runtime_failed" || e.type === "request.failed"));
  assert.doesNotMatch(JSON.stringify(d.events), /PRIVATE_ERROR/);
  if (scenario === "hang") await assert.rejects(c.send({ ...open, requestId: "again" }), /already exists/);
});

for (const phase of ["reconnecting", "backoff", "opening", "continuing"]) {
  test(`Stop remains reachable during ${phase}; ACK precedes one clean close`, async t => {
    const { c, d, prompts, loads } = await fixture(t, phase === "opening" ? "hang" : "normal",
      { crashRecovery: { backoffBaseMs: phase === "backoff" ? 3000 : 0, abortTimeoutMs: 500 } });
    let stop: Promise<void> | undefined;
    c.onEvent(e => { if ((phase === "reconnecting" || phase === "continuing") && notice(phase)(e)) stop = d.stop(); });
    await c.send(prompt());
    await d.wait(notice("reconnecting"));
    if (phase === "backoff") { await sleep(120); stop = d.stop(); }
    if (phase === "opening") {
      for (let i = 0; i < 200 && !loads().length; i++) await sleep(10);
      assert.equal(loads().length, 1);
      stop = d.stop();
    }
    const end = await d.wait(closed);
    await stop;
    assert.ok(end.type === "session.closed" && !end.error);
    assert.deepEqual(d.turns, ["started", "canceled"]);
    const terminal = d.events.findIndex(e => e.type === "session.turn" && e.state === "canceled");
    assert.ok(terminal < d.events.findIndex(ack("stop")) && d.events.findIndex(ack("stop")) < d.events.indexOf(end));
    assert.equal(prompts().length, 1);
    assert.equal(d.events.filter(closed).length, 1);
  });
}

test("concurrent host closes cancel admitted work once, preserve request reservations and close order", async t => {
  const { c, d, open } = await fixture(t, "hang", { crashRecovery: { abortTimeoutMs: 500 } });
  await c.send(prompt());
  await d.wait(notice("reconnecting"));
  await c.send(configure("config"));
  await assert.rejects(c.send(close("config")), /already in use/);
  await assert.rejects(c.send({ ...open, requestId: "duplicate" }), /already exists/);
  await assert.rejects(c.send({ type: "session.can_stop_runtime", requestId: "unsupported", sessionId: "s" }));
  await c.send(prompt("queued", "manual"));
  await c.send(prompt("extra", "manual"));
  await c.send(prompt("steer", "manual", "steer"));
  assert.ok(!d.events.some(receipt("queued")));
  assert.ok(d.events.some(receipt("extra")) && d.events.some(receipt("steer")));
  await Promise.all([c.send(close("a")), c.send(close("b"))]);
  await d.wait(ack("b"));
  assert.deepEqual(d.turns, ["started", "canceled"]);
  assert.equal(d.events.filter(closed).length, 1);
  assert.ok(d.events.findIndex(closed) < d.events.findIndex(ack("a")) && d.events.findIndex(ack("a")) < d.events.findIndex(ack("b")));
  for (const id of ["queued", "extra", "steer"]) {
    const results = d.events.filter(receipt(id));
    assert.ok(results.length === 1 && results[0].type === "session.prompt_result" && results[0].result.type === "failed");
  }
  assert.equal(d.events.filter(e => e.type === "request.failed" && e.requestId === "config").length, 1);
});

test("user input cuts backoff short; queued configuration precedes the single manual prompt", async t => {
  const { c, d, wire, prompts } = await fixture(t, "normal", { crashRecovery: { backoffBaseMs: 20000 } });
  await c.send(prompt());
  await d.wait(notice("reconnecting"));
  await sleep(100);
  await c.send(prompt("manual", "manual"));
  await c.send(configure("plan"));
  await d.wait(completed);
  assert.deepEqual(prompts(), ["PRIVATE_PROMPT", "manual"]);
  assert.ok(wire().some(row => row.mode === "plan"));
  assert.ok(d.events.findIndex(ack("plan")) < d.events.findIndex(receipt("manual")));
});

test("synchronous configure from continuing notice invalidates the second gate", async t => {
  const { c, d, prompts } = await fixture(t);
  c.onEvent(e => { if (notice("continuing")(e)) void c.send(configure("plan")); });
  await c.send(prompt());
  await d.wait(ack("plan"));
  assert.equal(prompts().length, 1);
  assert.deepEqual(d.turns, ["started", "canceled"]);
});

test("provider waits for saved crash settings; corrupting the file aborts backoff without reopening", async t => {
  let release!: (state: CrashRecoverySettingsState) => void;
  const gate = new Promise<CrashRecoverySettingsState>(resolve => { release = resolve; });
  let emit!: (state: CrashRecoverySettingsState) => void;
  const store = createCrashRecoverySettingsStore({
    read: () => gate,
    subscribe(listener) { emit = listener; return () => {}; },
  });
  t.after(() => store.dispose());
  const ready = t.mock.method(store, "ready");
  const opening = fixture(t, "normal", {
    crashRecoveryStore: store, crashRecovery: { enabled: false, backoffBaseMs: 20000 },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready.mock.callCount(), 1);
  release({ status: "ready", revision: "on", values: { enabled: true, maxReconnects: 1 } });
  const { c, d, loads, prompts } = await opening;
  await c.send(prompt());
  await d.wait(notice("reconnecting"));
  emit({ status: "invalid", revision: "broken", error: "PRIVATE_FILE_ERROR" });
  await d.wait(closed);
  assert.deepEqual(d.turns, ["started", "failed"]);
  assert.equal(loads().length, 0);
  assert.equal(prompts().length, 1);
});

for (const when of ["before", "after", "backoff", "opening", "continuing"]) {
  test(`disable releases the cache and invalidates recovery: ${when}`, async t => {
    const control = toggle(when !== "before");
    const { c, d, loads } = await fixture(t, when === "opening" ? "hang" : "normal", {
      crashRecoveryStore: control.store, crashRecovery: { backoffBaseMs: when === "backoff" ? 20000 : 0, abortTimeoutMs: 500 },
    });
    if (when === "after") control.set(false);
    if (when === "before" || when === "after") control.set(true);
    c.onEvent(e => { if (when === "continuing" && notice("continuing")(e)) control.set(false); });
    await c.send(prompt());
    if (when === "before" || when === "after") {
      await d.wait(e => e.type === "session.runtime_failed");
      assert.equal(loads().length, 0);
    } else {
      await d.wait(notice("reconnecting"));
      if (when === "opening" || when === "backoff") {
        await sleep(150);
        control.set(false);
      }
      await d.wait(closed);
      assert.deepEqual(d.turns, ["started", "failed"]);
    }
    await c.close();
    assert.equal(control.listeners.size, 0);
  });
}

for (const scenario of ["sse-cancel", "sse-continue"]) test(`SSE owns ${scenario} failure exclusively`, async t => {
  const { c, d, loads, prompts } = await fixture(t, scenario, { limits: { startup: 2000, cancel: 500, stall: 80 },
    recovery: { enabled: true, backoffBaseMs: 0 } });
  await c.send(prompt());
  await d.wait(e => e.type === "session.runtime_failed");
  assert.equal(loads().length, 0);
  assert.equal(prompts().length, scenario === "sse-cancel" ? 1 : 2);
  assert.ok(!d.events.some(notice("reconnecting")));
});

// Interpose only at the public ProviderConnection boundary. The transport,
// wire snapshots, SDK lifecycle and both orderings of the failure pair stay real.
function intercept(options: {
  event?(e: ProviderEvent, emit: (e: ProviderEvent) => void): void;
  send?(input: ProviderInput, emit: (e: ProviderEvent) => void): boolean;
}) {
  const sent: ProviderInput[] = [];
  let emit!: (e: ProviderEvent) => void;
  const shim: typeof runAcpProvider = args => {
    const sdk = runAcpProvider(args);
    return { ...sdk, async connect(request) {
      const core = await sdk.connect(request);
      return { ...core,
        onEvent(listener) {
          emit = listener;
          return core.onEvent(e => options.event ? options.event(e, emit) : emit(e));
        },
        async send(input) {
          sent.push(input);
          if (!options.send?.(input, emit)) await core.send(input);
        },
      };
    } };
  };
  return { shim, sent, emit: (e: ProviderEvent) => emit(e) };
}

for (const first of ["runtime", "turn", "only-turn"]) test(`failure pairing: ${first} and stale generation isolation`, async t => {
  let turn: ProviderEvent | undefined, runtime: ProviderEvent | undefined;
  const h = intercept({ event(e, emit) {
    if (e.type === "session.turn" && e.state === "failed") turn = e;
    else if (e.type === "session.runtime_failed") runtime = e;
    else { emit(e); return; }
    if (!turn || !runtime) return;
    if (first === "only-turn") emit(turn);
    else for (const event of first === "turn" ? [turn, runtime] : [runtime, turn]) emit(event);
  } });
  const { c, d, loads } = await fixture(t, "normal", { runAcpProvider: h.shim, crashRecovery: { detectTimeoutMs: 75 } });
  await c.send(prompt());
  if (first === "only-turn") {
    await d.wait(e => e.type === "session.turn" && e.state === "failed");
    assert.equal(loads().length, 0);
    assert.ok(!d.events.some(notice("reconnecting")));
    return;
  }
  await d.wait(completed);
  const count = d.events.length;
  h.emit(turn!);
  h.emit(runtime!);
  h.emit({ type: "session.closed", sessionId: "s" });
  h.emit({ type: "session.ready", requestId: "open", sessionId: "s" });
  assert.equal(d.events.length, count);
  await c.send(prompt("later", "manual"));
  await d.wait(completed, count);
  const opens = h.sent.filter(i => i.type === "session.open");
  assert.equal(opens.length, 2);
  assert.equal(opens[0].sessionId, "s");
  assert.notEqual(opens[1].sessionId, "s");
  assert.equal(opens[1].history, "skip");
  assert.ok(h.sent.some(i => i.type === "session.prompt" && i.prompt.clientMessageId === "later" && i.sessionId === opens[1].sessionId));
});

test("terminal and orphan ID retention is FIFO-bounded without evicting live sessions", async t => {
  t.mock.method(console, "log", () => {});
  const transport = {
    finished: Promise.resolve(),
    crashEligibility: () => ({ failureKind: "exit", candidate: true, reconnect: true, autoContinue: true,
      snapshot: { turnId: "turn", nativeSessionId: "native" } }),
  } as unknown as OwnedTransport;
  const lost: Array<{ sessionId: string; requestId: string }> = [], closedIds: string[] = [], orphanCloses: string[] = [];
  const recovery = new CrashRecovery({
    transport: () => transport, pending: () => false, stallBusy: () => false, invalidateStall() {},
    release: async () => true, forget() {}, restored: () => true, reply() {},
    publish(e) { if (e.type === "session.closed") closedIds.push(e.sessionId); },
    orphanClose(sdk) { orphanCloses.push(sdk); },
    async send(input) {
      if (input.type === "session.close") recovery.route({ type: "request.completed", requestId: input.requestId });
      if (input.type === "session.open") {
        lost.push({ sessionId: recovery.sdk(input.sessionId), requestId: input.requestId });
        recovery.route({ type: "request.failed", requestId: input.requestId, error: { message: "open failed" } });
      }
    },
  }, { enabled: true, backoffBaseMs: 60000 });
  t.after(() => recovery.close());
  const open = (sessionId: string) => {
    const requestId = "open-" + sessionId;
    recovery.admit({ type: "session.open", sessionId, requestId, history: "skip",
      config: { cwd: "/", env: {}, mcpServers: {}, settings: {}, persist: true } }, async () => {});
    recovery.route({ type: "session.opened", sessionId, requestId, cwd: "/", restoration: "core",
      capabilities: ["session.persistence"], persistence: { version: 1, data: { sessionId: "native" } } });
    recovery.route({ type: "session.config", sessionId, config: { models: [], modes: [], thinkingOptions: [] } });
    recovery.route({ type: "session.ready", sessionId, requestId });
  };
  open("live");
  for (let n = 0; n < 1025; n++) {
    const sessionId = "host-" + n;
    open(sessionId);
    recovery.route({ type: "session.turn", sessionId, state: "started", turnId: "turn" });
    recovery.route({ type: "session.runtime_failed", sessionId, error: { message: "exit" } });
    recovery.route({ type: "session.turn", sessionId, state: "failed", turnId: "turn", error: { message: "exit" } });
    await Promise.resolve(); // cleanup -> backoff; explicit input skips the timer
    const input = prompt();
    assert.ok(input.type === "session.prompt");
    await recovery.admit({ ...input, sessionId }, async () => {});
  }
  assert.equal(closedIds.length, 1025);
  assert.throws(() => open("live"), /already exists/);
  assert.equal(recovery.admit({ ...close("old"), sessionId: "host-0" }, async () => {}), undefined);
  assert.ok(recovery.admit({ ...close("recent"), sessionId: "host-1" }, async () => {}));
  assert.equal(lost.length, 1025);
  for (const late of lost) recovery.route({ type: "session.ready", ...late });
  assert.deepEqual(orphanCloses, lost.slice(1).map(e => e.sessionId));
});

test("failed opening then late ready closes only the orphan SDK ID", async t => {
  let orphan: Extract<ProviderInput, { type: "session.open" }> | undefined;
  const h = intercept({ send(input, emit) {
    if (input.type === "session.open" && input.sessionId !== "s") {
      orphan = input;
      emit({ type: "session.runtime_failed", sessionId: input.sessionId, error: { message: "PRIVATE_FAILURE" } });
      emit({ type: "request.failed", requestId: input.requestId, error: { message: "PRIVATE_FAILURE" } });
      return true;
    }
    return input.type === "session.close" && input.sessionId !== "s";
  } });
  const { c, d } = await fixture(t, "normal", { runAcpProvider: h.shim });
  await c.send(prompt());
  await d.wait(closed);
  assert.ok(orphan);
  const late = { type: "session.ready", requestId: orphan.requestId, sessionId: orphan.sessionId } as const;
  h.emit(late);
  h.emit(late);
  assert.deepEqual(h.sent.filter(i => i.type === "session.close").map(i => i.sessionId), ["s", orphan.sessionId]);
  assert.equal(d.events.filter(closed).length, 1);
  assert.deepEqual(d.turns, ["started", "failed"]);
  assert.doesNotMatch(JSON.stringify(d.events), /PRIVATE_FAILURE/);
});

for (const op of ["close", "open"]) test(`unsettled ${op} times out; abort is bounded and quarantines the host ID`, async t => {
  const h = intercept({ send(input) {
    return op === "open" ? input.type === "session.open" && input.sessionId !== "s" : input.type === "session.close";
  } });
  const { c, d, open } = await fixture(t, "normal", { runAcpProvider: h.shim,
    crashRecovery: { closeTimeoutMs: 100, openTimeoutMs: 100, abortTimeoutMs: 80 } });
  await c.send(prompt());
  await d.wait(closed);
  assert.deepEqual(d.turns, ["started", "failed"]);
  await assert.rejects(c.send({ ...open, requestId: "again" }), /already exists/);
  assert.equal(h.sent.filter(i => i.type === "session.close").length, 1);
  await c.send(close("after"));
  await d.wait(ack("after"));
  if (op === "open") {
    const lost = h.sent.find(i => i.type === "session.open" && i.sessionId !== "s");
    assert.ok(lost?.type === "session.open");
    h.emit({ type: "session.ready", requestId: lost.requestId, sessionId: lost.sessionId });
    assert.ok(h.sent.some(i => i.type === "session.close" && i.sessionId === lost.sessionId));
  }
});

for (const decision of ["none", "failed", "revoked"]) {
  test(`native full-access collision never grants automatic approvals: ${decision}`, async t => {
    const h = intercept({ send(i, emit) {
      if (decision !== "failed" || i.type !== "session.configure") return false;
      emit({ type: "request.failed", requestId: i.requestId, error: { message: "refused" } });
      return true;
    } });
    const { c, d, loads, prompts } = await fixture(t, "collision", { runAcpProvider: h.shim });
    if (decision !== "none") {
      await c.send({ ...configure("grant"), changes: { mode: "full-access" } });
      if (decision === "failed") await d.wait(e => e.type === "request.failed" && e.requestId === "grant");
      else {
        await d.wait(ack("grant"));
        await c.send(configure("revoke"));
        await d.wait(ack("revoke"));
      }
    }
    const from = d.events.length;
    await c.send(prompt());
    await d.wait(e => e.type === "session.config" && e.config.mode === "full-access", from);
    await d.wait(closed);
    assert.deepEqual(d.turns, ["started", "failed"]);
    assert.equal(h.sent.filter(i => i.type === "session.open").length, 1);
    assert.ok(!d.events.some(notice("reconnecting")));
    assert.equal(loads().length, 0);
    assert.equal(prompts().length, 1);
    assert.ok(!d.events.some(notice("continuing")));
  });
}

for (const queued of [false, true]) test(`confirmed host Full access survives reopen, queued=${queued}`, async t => {
  const h = intercept({});
  const { c, d } = await fixture(t, "normal", { runAcpProvider: h.shim, crashRecovery: { backoffBaseMs: queued ? 80 : 0 } });
  if (queued) {
    await c.send(prompt());
    await d.wait(notice("reconnecting"));
  }
  await c.send({ ...configure("grant"), changes: { mode: "full-access" } });
  await d.wait(ack("grant"));
  await c.send(prompt("after-grant"));
  await d.wait(completed);
  const opens = h.sent.filter(i => i.type === "session.open");
  assert.equal(opens.length, queued ? 3 : 2);
  assert.equal(opens.at(-1)!.config.mode, "full-access");
});

test("deferred SDK steer retires a reconnected session before the replacement failure receipt", async t => {
  const h = intercept({});
  const { c, d, open } = await fixture(t, "normal", { runAcpProvider: h.shim });
  await c.send(prompt());
  await d.wait(completed);
  await c.send(prompt("deferred", "defer"));
  await d.wait(e => e.type === "timeline.item" && e.item.type === "tool_call" && e.item.callId === "restored-job");
  await sleep(60); // the SDK enters deferred mode after draining notifications
  await c.send(prompt("steer", "deferred-steer", "steer"));
  const steer = await d.wait(receipt("steer"));
  assert.ok(steer.type === "session.prompt_result" && steer.result.type === "steer");
  await d.wait(e => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("steer pending"));
  const sdk = h.sent.find(i => i.type === "session.prompt" && i.prompt.clientMessageId === "steer");
  assert.ok(sdk?.type === "session.prompt" && sdk.sessionId !== "s");
  await c.send(prompt("replacement", "manual"));
  const retired = await d.wait(closed);
  const failed = await d.wait(receipt("replacement"));
  assert.ok(failed.type === "session.prompt_result" && failed.result.type === "failed");
  assert.equal(failed.sessionId, "s");
  assert.ok(d.events.indexOf(retired) < d.events.indexOf(failed));
  await c.send({ ...open, requestId: "reuse" });
  await d.wait(e => e.type === "session.ready" && e.requestId === "reuse");
  const count = d.events.length;
  h.emit({ ...failed, sessionId: sdk.sessionId });
  h.emit({ type: "session.closed", sessionId: sdk.sessionId });
  assert.equal(d.events.length, count);
  assert.equal(d.events.filter(receipt("replacement")).length, 1);
  await c.send(prompt("replacement", "manual"));
  await d.wait(completed, count);
  assert.equal(d.events.filter(receipt("replacement")).length, 2);
});

for (const done of [false, true]) test(`idle approval before next crash requires a real tool outcome: done=${done}`, async t => {
  const { c, d, loads, prompts } = await fixture(t, done ? "idle-approval-done" : "idle-approval");
  await c.send(prompt());
  const approval = await d.wait(e => e.type === "session.permission");
  assert.ok(approval.type === "session.permission");
  await d.wait(notice("manual"));
  assert.equal(d.active, undefined);
  await c.send({ type: "session.permission", sessionId: "s", permissionId: approval.request.id, response: { behavior: "allow" } });
  await d.wait(e => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("answered"));
  const from = d.events.length;
  await c.send(prompt("next"));
  await d.wait(done ? completed : notice("manual"), from);
  assert.equal(loads().length, 2);
  assert.equal(prompts().length, done ? 3 : 2);
  assert.equal(d.events.slice(from).some(notice("continuing")), done);
});

test("post-load in_progress for a replayed pending tool prevents continuation", async t => {
  const { c, d, prompts } = await fixture(t, "resume-tool");
  await c.send(prompt());
  await d.wait(notice("manual"));
  assert.ok(d.events.some(e => e.type === "timeline.item" && e.item.type === "tool_call" &&
    e.item.callId === "restored-job" && e.item.status === "running"));
  assert.ok(!d.events.some(notice("continuing")));
  assert.equal(prompts().length, 1);
});

test("rejected wire steer does not release a running SSE continuation to crash recovery", async t => {
  const { c, d, loads, prompts, wire } = await fixture(t, "sse-reject-steer", {
    limits: { startup: 2000, cancel: 500, stall: 150 }, recovery: { enabled: true, backoffBaseMs: 0 },
  });
  await c.send(prompt());
  await d.wait(e => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("sse active"));
  await c.send(prompt("rejected", "reject-steer", "steer"));
  const result = await d.wait(receipt("rejected"));
  assert.ok(result.type === "session.prompt_result" && result.result.type === "failed");
  // Both events must pass through; the SDK may emit them on different ticks.
  await d.wait(e => e.type === "session.runtime_failed");
  await d.wait(e => e.type === "session.turn" && e.state === "failed");
  assert.equal(wire().filter(row => row.method === "session/cancel").length, 1);
  assert.equal(prompts().length, 3);
  assert.equal(loads().length, 0);
  assert.deepEqual(d.turns, ["started", "canceled", "started", "failed"]);
  assert.ok(!d.events.some(notice("reconnecting")));
});

test("permission drift after load prevents automatic continuation", async t => {
  const h = intercept({ event(e, emit) {
    if (e.type === "session.config" && e.sessionId !== "s") emit({ ...e, config: { ...e.config, mode: "full-access" } });
    else emit(e);
  } });
  const { c, d, prompts } = await fixture(t, "normal", { runAcpProvider: h.shim });
  await c.send(prompt());
  await d.wait(notice("manual"));
  assert.deepEqual(d.turns, ["started", "canceled"]);
  assert.equal(prompts().length, 1);
});

test("Stop during a queued configuration cancels both receipts, not the next turn", async t => {
  const { c, d, prompts, wire } = await fixture(t, "config-hang", { crashRecovery: { backoffBaseMs: 5000 } });
  await c.send(prompt());
  await d.wait(notice("reconnecting"));
  await c.send(configure("queued-config"));
  await c.send(prompt("queued"));
  for (let i = 0; i < 200 && !wire().some(row => row.mode === "plan"); i++) await sleep(10);
  assert.ok(wire().some(row => row.mode === "plan"));
  await d.stop();
  await d.wait(closed);
  assert.equal(d.events.filter(e => e.type === "request.failed" && e.requestId === "queued-config").length, 1);
  assert.equal(d.events.filter(receipt("queued")).length, 1);
  assert.equal(prompts().length, 1);
});

test("local activity keeps its registry entry and observer throughout a same-native reopen", async t => {
  const registry = new SessionRegistry();
  const registered = t.mock.method(registry, "register"), unregistered = t.mock.method(registry, "unregister");
  const { c, d } = await fixture(t, "normal", { sessionRegistry: registry, subagentReadyDelayMs: 0,
    localActivityStore: { get: () => ({ enabled: true }), ready: async () => ({ enabled: true }), onChange: () => () => {}, dispose() {} } });
  const before = registry.get("s");
  assert.ok(before);
  await c.send(prompt());
  await d.wait(completed);
  assert.deepEqual(registry.get("s"), before);
  assert.equal(registered.mock.callCount(), 1);
  assert.equal(unregistered.mock.callCount(), 0);
  await c.send(close("done"));
  await d.wait(ack("done"));
  assert.equal(unregistered.mock.callCount(), 1);
});

function proxySettings() {
  const values = { enabled: true, directTools: [] as string[] };
  return { values, store: { get: () => values, ready: async () => values, dispose() {} } };
}
for (const mode of ["off", "on", "both"]) test(`proxy is rebuilt from original open input, toggle ${mode}`, async t => {
  const { values, store } = proxySettings();
  const stops: number[] = [], starts: string[] = [];
  values.enabled = mode !== "on";
  const { c, d, wire } = await fixture(t, "normal", {
    mcpProxyStore: store,
    createMcpProxy: async options => {
      starts.push(options.headers?.authorization ?? "");
      const n = starts.length;
      assert.equal(stops.length, n - 1);
      return { url: `http://127.0.0.1:500${n}/mcp`, headers: { authorization: "PRIVATE_PROXY" },
        coerce() { throw new Error("unused"); }, async close() { await sleep(15); stops.push(n); } };
    },
  });
  values.enabled = mode !== "off";
  await c.send(prompt());
  await d.wait(completed);
  assert.deepEqual(starts, mode === "both" ? ["PRIVATE_HEADER", "PRIVATE_HEADER"] : ["PRIVATE_HEADER"]);
  assert.equal(wire().find(r => r.method === "session/load")?.proxy?.includes(":500"), mode !== "off");
  await c.close();
  assert.equal(stops.length, starts.length);
});

test("Stop cancels only the reopening proxy and prevents a late launch", async t => {
  const { values, store } = proxySettings();
  values.enabled = false;
  let started = false, stopped = false;
  const { c, d, loads } = await fixture(t, "normal", { mcpProxyStore: store,
    createMcpProxy: options => new Promise((_, reject) => {
      started = true;
      options.signal!.addEventListener("abort", () => { stopped = true; reject(new Error("PRIVATE")); });
    }) });
  values.enabled = true;
  await c.send(prompt());
  for (let i = 0; i < 150 && !started; i++) await sleep(10);
  assert.ok(started);
  await d.stop();
  await d.wait(closed);
  assert.ok(stopped);
  assert.equal(loads().length, 0);
});

test("a public restored question is buffered, remapped, and can be answered synchronously only by its new ID", async t => {
  const h = intercept({
    event(e, emit) {
      emit(e);
      if (e.type === "session.opened" && e.sessionId !== "s") emit({ type: "session.permission", sessionId: e.sessionId,
        request: { id: "elicitation:1", name: "fixture", kind: "question" } });
    },
    send(i, emit) {
      if (i.type !== "session.permission") return false;
      emit({ type: "session.permission_resolved", sessionId: i.sessionId, permissionId: i.permissionId });
      return true;
    },
  });
  const { c, d, prompts } = await fixture(t, "normal", { runAcpProvider: h.shim });
  let questionId: string | undefined;
  c.onEvent(e => {
    if (e.type !== "session.permission") return;
    questionId = e.request.id;
    void c.send({ type: "session.permission", sessionId: "s", permissionId: e.request.id, response: { behavior: "deny" } });
  });
  await c.send(prompt());
  await d.wait(notice("manual"));
  assert.ok(questionId && questionId !== "elicitation:1");
  assert.ok(d.events.some(e => e.type === "session.permission_resolved" && e.permissionId === questionId));
  assert.ok(h.sent.some(i => i.type === "session.permission" && i.permissionId === "elicitation:1" && i.sessionId !== "s"));
  assert.equal(prompts().length, 1);
});

for (const when of ["detecting", "closing", "opening", "validating"]) {
  test(`concurrent closes during ${when} never release a continuation`, async t => {
    let closeStarted = false;
    const h = intercept({
      event(e, emit) {
        if (when === "detecting" && e.type === "session.turn" && e.state === "failed") return;
        emit(e);
      },
      send(input, emit) {
        if (input.type !== "session.close" || when !== "closing") return false;
        closeStarted = true;
        setTimeout(() => emit({ type: "request.completed", requestId: input.requestId }), 120);
        return true;
      },
    });
    const { c, d, loads, prompts } = await fixture(t, when === "opening" ? "hang" : "normal",
      { runAcpProvider: h.shim, crashRecovery: { abortTimeoutMs: 500 } });
    const both = () => Promise.all([c.send(close("first-close")), c.send(close("second-close"))]);
    let closing: Promise<void[]> | undefined;
    c.onEvent(e => {
      if (when === "validating" && e.type === "session.config") closing = both();
    });
    await c.send(prompt());
    if (when === "detecting") {
      await d.wait(e => e.type === "timeline.item" && e.item.type === "assistant_message");
      await sleep(80);
      closing = both();
    } else if (when === "validating") await d.wait(ack("second-close"));
    else {
      for (let i = 0; i < 150 && !(when === "opening" ? loads().length : closeStarted); i++) await sleep(10);
      closing = both();
    }
    await closing;
    await d.wait(ack("second-close"));
    assert.deepEqual(d.turns, ["started", "canceled"]);
    assert.equal(prompts().length, 1);
    assert.equal(d.events.filter(closed).length, 1);
    assert.ok(d.events.findIndex(closed) < d.events.findIndex(ack("first-close")));
    assert.ok(d.events.findIndex(ack("first-close")) < d.events.findIndex(ack("second-close")));
  });
}

test("failed initial open removes the reservation and cache; no late credentials in a second open", async t => {
  let fail = true;
  const h = intercept({ send(i, emit) {
    if (i.type !== "session.open" || !fail) return false;
    fail = false;
    emit({ type: "request.failed", requestId: i.requestId, error: { message: "unavailable" } });
    return true;
  } });
  const root = mkdtempSync(join(tmpdir(), "agy-retry-"));
  const c = await provider({ checkVersion: async () => "1.6.1", runAcpProvider: h.shim,
    crashRecovery: { enabled: true, backoffBaseMs: 0 } }).connect({ versions: [1], capabilities: ["session.persistence", "prompt.message"],
    launch: { command: process.execPath, args: [fileURLToPath(new URL("./crash-fixture.mjs", import.meta.url))],
      env: { HOME: root, TRACE: join(root, "wire") } } });
  t.after(async () => { await c.close(); rmSync(root, { recursive: true, force: true }); });
  const d = new Daemon(c);
  for (const requestId of ["failed", "next"]) await c.send({ type: "session.open", requestId, sessionId: "s", history: "skip",
    config: { cwd: root, env: { ENV: requestId }, settings: {}, mcpServers: {}, persist: true } });
  await d.wait(e => e.type === "session.ready");
  await c.send(prompt());
  await d.wait(completed);
  assert.equal(h.sent.filter(i => i.type === "session.open").at(-1)?.config.env.ENV, "next");
});

test("provider close cancels recovery and pending input during backoff", async t => {
  const { c, d, loads } = await fixture(t, "normal", { crashRecovery: { backoffBaseMs: 3000 } });
  await c.send(prompt());
  await d.wait(notice("reconnecting"));
  await c.send(configure("held"));
  const before = d.events.length;
  await c.close();
  await assert.rejects(c.send(prompt("later")), /closed/);
  assert.equal(d.events.length, before);
  assert.equal(loads().length, 0);
});

for (const error of ["continuation admission", "continuation receipt", "configuration", "queued input", "reopen", "cleanup"]) {
  test(`recovery owns failed ${error}, hides SDK internals and never retries blindly`, async t => {
    const h = intercept({ send(i, emit) {
      if (i.type === "session.open" && i.sessionId !== "s" && error === "reopen") throw Error("PRIVATE_OPEN");
      if (i.type === "session.close" && error === "cleanup") {
        emit({ type: "request.failed", requestId: i.requestId, error: { message: "PRIVATE_CLOSE" } });
        return true;
      }
      if (i.type === "session.configure" && error === "configuration") throw Error("PRIVATE_CONFIG");
      if (i.type !== "session.prompt" || i.sessionId === "s") return false;
      if (error === "continuation admission" || error === "queued input") throw Error("PRIVATE_REJECTION");
      if (error === "continuation receipt") {
        emit({ type: "session.prompt_result", sessionId: i.sessionId, clientMessageId: i.prompt.clientMessageId,
          result: { type: "failed", error: { message: "PRIVATE_RESULT" } } });
        return true;
      }
      return false;
    } });
    const { c, d, prompts } = await fixture(t, "normal", { runAcpProvider: h.shim });
    c.onEvent(e => {
      if (!notice("reconnecting")(e)) return;
      if (error === "configuration") void c.send(configure("config"));
      if (error === "queued input" || error === "configuration") void c.send(prompt("queued", "manual"));
    });
    await c.send(prompt());
    if (error.startsWith("continuation")) {
      await d.wait(notice("manual"));
      assert.equal(d.events.filter(e => e.type === "session.prompt_result").length, 1);
    } else if (error === "queued input") {
      const reply = await d.wait(receipt("queued"));
      assert.ok(reply.type === "session.prompt_result" && reply.result.type === "failed");
    } else {
      await d.wait(closed);
      assert.deepEqual(d.turns, ["started", "failed"]);
      if (error === "configuration") {
        assert.equal(d.events.filter(receipt("queued")).length, 1);
        assert.equal(d.events.filter(e => e.type === "request.failed" && e.requestId === "config").length, 1);
      }
    }
    assert.equal(prompts().length, 1);
    assert.doesNotMatch(JSON.stringify(d.events), /PRIVATE_(OPEN|CLOSE|CONFIG|REJECTION|RESULT)/);
  });
}

test("reconnect queue is bounded; configure reservations settle in submission order", async t => {
  const { c, d } = await fixture(t, "normal", { crashRecovery: { backoffBaseMs: 20000 } });
  await c.send(prompt());
  await d.wait(notice("reconnecting"));
  for (let i = 0; i < 9; i++) await c.send(configure("config-" + i));
  assert.ok(d.events.some(e => e.type === "request.failed" && e.requestId === "config-8"));
  await c.send(prompt("queued", "manual"));
  await assert.rejects(c.send(prompt("queued", "manual")), /already in use/);
  await d.wait(completed);
  assert.deepEqual(d.events.flatMap(e => e.type === "request.completed" ? [e.requestId] : []),
    Array.from({ length: 8 }, (_, i) => "config-" + i));
  assert.equal(d.events.filter(receipt("queued")).length, 1);
});

test("aborted proxy startup disposes a late listener without sending session.open", async t => {
  const { values, store } = proxySettings();
  values.enabled = false;
  let late: (() => void) | undefined, releases = 0;
  const { c, d, loads } = await fixture(t, "normal", { mcpProxyStore: store,
    createMcpProxy: () => new Promise(resolve => { late = () => resolve({
      url: "http://127.0.0.1:5050/mcp", headers: {}, coerce() { throw new Error("unused"); },
      async close() { releases++; },
    }); }) });
  values.enabled = true;
  await c.send(prompt());
  for (let i = 0; i < 200 && !late; i++) await sleep(10);
  assert.ok(late);
  await d.stop();
  await d.wait(closed);
  late();
  await sleep(20);
  assert.equal(releases, 1);
  assert.equal(loads().length, 0);
});

test("a failed proxy drain blocks reopening, even after the SDK acknowledges close", async t => {
  const { store } = proxySettings();
  const { c, d, loads } = await fixture(t, "normal", { mcpProxyStore: store,
    createMcpProxy: async () => ({
      url: "http://127.0.0.1:5050/mcp", headers: {}, coerce() { throw new Error("unused"); },
      async close() { throw Error("PRIVATE_PROXY_CLOSE"); },
    }) });
  await c.send(prompt());
  await d.wait(closed);
  assert.deepEqual(d.turns, ["started", "failed"]);
  assert.equal(loads().length, 0);
});

test("invalid reconnect limit fails closed", async t => {
  const { c, d, loads } = await fixture(t, "normal", { crashRecovery: { maxReconnects: 6 } });
  await c.send(prompt());
  await d.wait(e => e.type === "session.runtime_failed");
  assert.equal(loads().length, 0);
});

test("a native ID known only to the wire cannot grant recovery after missing opened persistence", async t => {
  const h = intercept({ event(e, emit) {
    emit(e.type === "session.opened" ? { ...e, persistence: undefined } : e);
  } });
  const { c, d, loads } = await fixture(t, "normal", { runAcpProvider: h.shim });
  await c.send(prompt());
  await d.wait(e => e.type === "session.runtime_failed");
  assert.equal(loads().length, 0);
  assert.ok(!d.events.some(notice("reconnecting")));
});

test("a foreign native identity on reopen is closed and cannot receive the queued message", async t => {
  const h = intercept({ event(e, emit) {
    emit(e.type === "session.opened" && e.sessionId !== "s"
      ? { ...e, persistence: { version: 1, data: { sessionId: "foreign" } } } : e);
  } });
  const { c, d, prompts } = await fixture(t, "normal", { runAcpProvider: h.shim });
  c.onEvent(e => { if (notice("reconnecting")(e)) void c.send(prompt("queued", "manual")); });
  await c.send(prompt());
  await d.wait(closed);
  assert.deepEqual(d.turns, ["started", "failed"]);
  assert.equal(d.events.filter(receipt("queued")).length, 1);
  assert.equal(prompts().length, 1);
});

test("confirmed retirement permits a fresh open; rejected admission cannot occupy the host ID", async t => {
  const control = toggle();
  const h = intercept({ send(i) {
    if (i.type === "session.open" && i.requestId === "refused") throw Error("refused");
    return false;
  } });
  const { c, d, open } = await fixture(t, "load-error", { runAcpProvider: h.shim, crashRecoveryStore: control.store });
  control.set(true);
  await c.send(prompt());
  await d.wait(closed);
  await assert.rejects(c.send({ ...open, requestId: "refused" }), /refused/);
  await c.send({ ...open, requestId: "fresh" });
  await d.wait(e => e.type === "session.ready" && e.requestId === "fresh");
  await c.send(prompt("manual", "manual"));
  await d.wait(completed);
});

test("a committed non-default mode is applied on load before the continuation", async t => {
  const h = intercept({});
  const { c, d, wire } = await fixture(t, "normal", { runAcpProvider: h.shim });
  await c.send(configure("before"));
  await d.wait(ack("before"));
  await c.send(prompt());
  await d.wait(completed);
  const restored = h.sent.filter(i => i.type === "session.open")[1];
  assert.equal(restored.config.mode, "plan");
  const afterLoad = wire().slice(wire().findIndex(row => row.method === "session/load") + 1);
  assert.equal(afterLoad[0].mode, "plan");
  assert.equal(afterLoad[1].method, "session/prompt");
});
