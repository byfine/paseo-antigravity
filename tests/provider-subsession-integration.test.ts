import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { JsonlFileReader } from "../server/subagent-transcript.ts";
import { SessionRegistry } from "../server/session-registry.ts";
import { provider } from "../server/provider.ts";
import { createLocalActivitySettingsStore } from "../server/settings-store.ts";
import type { LocalActivitySettingsHandle, LocalActivitySettingsState } from "../server/settings-store.ts";

function makeTempRoot(prefix: string): string {
  const base = path.resolve(".tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function createFakeLocalActivityStore(initialEnabled = false) {
  let listener: ((state: LocalActivitySettingsState) => void) | undefined;
  let rev = 1;
  const handle = {
    read: async (): Promise<LocalActivitySettingsState> => ({
      status: "ready",
      revision: `rev-${rev}`,
      values: { enabled: initialEnabled },
    }),
    subscribe: (next: (state: LocalActivitySettingsState) => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as LocalActivitySettingsHandle;
  const store = createLocalActivitySettingsStore(handle);
  return {
    store,
    setEnabled(enabled: boolean) {
      rev += 1;
      listener?.({ status: "ready", revision: `rev-${rev}`, values: { enabled } });
    },
  };
}

function createFixtureScript(dir: string): string {
  const scriptPath = path.join(dir, "fixture.mjs");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
import { existsSync, writeFileSync } from "node:fs";
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") {
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (m.method === "session/new") {
    reply({ sessionId: "native-root", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/load") {
    update("native-root", { sessionUpdate: "tool_call", toolCallId: "history-call",
      title: "invoke_subagent", kind: "other", status: "completed",
      rawInput: { Role: "Explorer", TypeName: "research", Prompt: "Inspect repo" } });
    reply({ modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") return reply({});
  if (m.method === "session/prompt") {
    const text = (m.params?.prompt ?? []).map((b) => b.text ?? "").join(" ");
    if (text.includes("<chat-history-summary>")) writeFileSync("wire-prompt.txt", text);
    if (text.includes("LIVE_CHILD")) {
      update("native-root", { sessionUpdate: "tool_call", toolCallId: "live-call",
        name: "invoke_subagent", title: "invoke_subagent", kind: "other", status: "in_progress",
        rawInput: { Role: "Reviewer", Prompt: "Review" } });
      const timer = setInterval(() => {
        if (!existsSync("release-call")) return;
        clearInterval(timer);
        update("native-root", { sessionUpdate: "tool_call_update", toolCallId: "live-call",
          status: "completed", rawOutput: "created" });
        reply({ stopReason: "end_turn" });
      }, 10);
      return;
    }
    if (text.includes("EMIT_DEFINE_SUBAGENT")) {
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "def-1",
        title: "define_subagent",
        kind: "other",
        status: "in_progress",
        rawInput: { Name: "A", Description: "d", SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT" },
      });
      update("native-root", {
        sessionUpdate: "tool_call_update",
        toolCallId: "def-1",
        status: "completed",
        rawOutput: "TOP_SECRET_SYSTEM_PROMPT",
      });
    }
    update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    return reply({ stopReason: "end_turn" });
  }
});
`,
  );
  return scriptPath;
}

async function waitFor(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  from = 0,
  timeoutMs = 5000,
): Promise<ProviderEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = events.slice(from).find(predicate);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for event. Seen: ${JSON.stringify(events.slice(from))}`);
    }
    await sleep(15);
  }
}

for (const kind of ["wrapped", "remote"]) {
  test(`provider registers ${kind} sessions as unobservable even with a persistence ID`, async (t) => {
    const sessionRegistry = new SessionRegistry();
    const providerId = "better-paseo-antigravity";
    sessionRegistry.setDefaultAppDataDir(providerId, "/previous");
    let emit!: (event: ProviderEvent) => void;
    const conn = await provider({
      sessionRegistry,
      checkVersion: async () => "1.6.1",
      runAcpProvider: () => ({
        id: "mock", label: "mock", connect: async () => ({
          version: 1, capabilities: [],
          onEvent(listener) { emit = listener; return () => {}; },
          async send() {
            emit({ type: "session.opened", sessionId: "s", requestId: "open", cwd: "/",
              capabilities: [], restoration: "core", persistence: { version: 1, data: { sessionId: "native" } } });
          },
          async close() {},
        }),
      }),
    }).connect({
      versions: [1], capabilities: [],
      launch: { command: "mock", args: kind === "remote" ? ["--remote-agent"] : [], env: {} },
    });
    t.after(() => conn.close());
    await conn.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip",
      config: { cwd: "/", env: {}, settings: {}, mcpServers: {}, persist: true,
        ...(kind === "wrapped" ? { wrap: ["wrapper"] } : {}) },
    });
    assert.equal(sessionRegistry.get("s")?.observable, false);
    assert.equal(sessionRegistry.persistenceDir(providerId, "native"), undefined);
    if (kind === "remote") assert.equal(sessionRegistry.getDefaultAppDataDir(providerId), undefined);
  });
}

test("provider emits no subsessions by default when localActivityStore is omitted", async (t) => {
  const root = makeTempRoot("provider-subsessions-default-off-");
  let conn: Awaited<ReturnType<ReturnType<typeof provider>["connect"]>> | undefined;
  t.after(async () => {
    try {
      await conn?.close();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const swarmDir = path.join(appDataDir, "brain", "native-root", ".system_generated", "swarm");
  const workerId = "worker-default-off-1111";
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Hidden Swarm",
      members: { builder: { conversation_id: workerId, role: "author", phase: "working", killed: false } },
    }),
  );

  conn = await provider({ checkVersion: async () => "1.6.1", subagentReadyDelayMs: 0 }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    launch: {
      command: process.execPath,
      args: [script, `--app-data-dir=${appDataDir}`],
      env: { PATH: process.env.PATH ?? "" },
    },
  });

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));
  await conn.send({
    type: "session.open",
    requestId: "open-off",
    sessionId: "s",
    history: "replay",
    persistence: { version: 1, data: { sessionId: "native-root" } },
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  await sleep(250);
  assert.equal(events.some((e) => "sessionId" in e && e.sessionId === workerId), false);
});

test("provider emits subagent and swarm worker subsessions after parent open, redacts define_subagent, and stops on toggle off and close", async (t) => {
  const root = makeTempRoot("provider-subsessions-");
  let conn: Awaited<ReturnType<ReturnType<typeof provider>["connect"]>> | undefined;
  let disposeStore: (() => void) | undefined;
  t.after(async () => {
    try {
      await conn?.close();
    } finally {
      disposeStore?.();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const rootBrainDir = path.join(appDataDir, "brain", "native-root", ".system_generated");
  const rootTranscript = path.join(rootBrainDir, "logs", "transcript.jsonl");
  const subagentId = "subagent-11111111-2222-3333-4444-555555555555";
  const subagentTranscript = path.join(appDataDir, "brain", subagentId, ".system_generated", "logs", "transcript.jsonl");
  const workerId = "worker-11111111-2222-3333-4444-555555555555";
  const workerTranscript = path.join(appDataDir, "brain", workerId, ".system_generated", "logs", "transcript.jsonl");
  const worker2Id = "worker-22222222-2222-3333-4444-555555555555";
  const swarmDir = path.join(rootBrainDir, "swarm");

  writeJsonl(rootTranscript, [
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:00Z",
      tool_calls: [
        { name: "define_subagent", args: { Name: "Helper", Description: "Safe helper", SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT" } },
        { name: "invoke_subagent", args: { Role: "Explorer", TypeName: "research", Prompt: "Inspect repo" } },
      ],
    },
    { step_index: 2, source: "TOOL", type: "GENERIC", status: "DONE", created_at: "2026-12-21T03:00:01Z", content: "Defined helper subagent" },
    { step_index: 3, source: "TOOL", type: "GENERIC", status: "DONE", created_at: "2026-12-21T03:00:01Z", content: `Created the following subagent:\n${JSON.stringify({ conversationId: subagentId })}` },
  ]);
  writeJsonl(subagentTranscript, [
    { step_index: 1, source: "USER", type: "USER_INPUT", status: "DONE", created_at: "2026-12-21T03:00:01Z", content: "<USER_REQUEST>\nInspect repo\n</USER_REQUEST>" },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:02Z",
      content: "Explorer report",
      tool_calls: [{ name: "define_subagent", args: { Name: "Nested", Description: "Nested safe", SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT" } }],
    },
  ]);
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Demo Swarm",
      members: { builder: { conversation_id: workerId, role: "author", phase: "working", killed: false } },
    }),
  );
  writeFileSync(
    path.join(swarmDir, "plan.json"),
    JSON.stringify({ goal: { title: "Ship", line: "Build it" }, tasks: { builder: "Write code" }, threads: [] }),
  );
  writeJsonl(workerTranscript, [
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-21T03:00:03Z", content: "Worker update" },
  ]);

  const { store: localActivityStore, setEnabled } = createFakeLocalActivityStore(true);
  disposeStore = () => localActivityStore.dispose();

  const sessionRegistry = new SessionRegistry();
  conn = await provider({ checkVersion: async () => "1.6.1", localActivityStore, sessionRegistry }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    launch: {
      command: process.execPath,
      args: [script],
      env: { PATH: process.env.PATH ?? "", ANTIGRAVITY_HOME: root },
    },
  });

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-r",
    sessionId: "s",
    history: "replay",
    persistence: { version: 1, data: { sessionId: "native-root" } },
    config: { cwd: root, env: { ANTIGRAVITY_HOME: appDataDir }, settings: {}, mcpServers: {}, persist: true },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  const entry = sessionRegistry.get("s");
  assert.ok(entry && entry.observable !== false);
  assert.equal(entry.appDataDir, appDataDir);
  await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === subagentId);
  await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === workerId);

  const parentOpenIndex = events.findIndex((e) => e.type === "session.opened" && e.sessionId === "s");
  assert.ok(parentOpenIndex >= 0);
  const parentOpen = events[parentOpenIndex];
  assert.ok(parentOpen?.type === "session.opened");
  assert.ok(parentOpen.capabilities.includes("session.subsession"));
  for (const idx of events.map((e, i) => ("sessionId" in e && (e.sessionId === subagentId || e.sessionId === workerId) ? i : -1)).filter((i) => i >= 0)) {
    assert.ok(idx > parentOpenIndex, "child events must only emit after parent session.opened");
  }

  const subOpen = events.find((e) => e.type === "session.opened" && e.sessionId === subagentId);
  assert.ok(subOpen?.type === "session.opened");
  assert.equal(subOpen.parentSessionId, "s");
  assert.equal(subOpen.restoration, "parent");
  assert.equal(subOpen.toolCallId, "history-call");
  function assertLinked(callId: string, childId: string) {
    const last = events.filter((e) => e.type === "timeline.item" && e.sessionId === "s" &&
      e.item.type === "tool_call" && e.item.callId === callId).at(-1);
    assert.ok(last?.type === "timeline.item" && last.item.type === "tool_call");
    assert.equal(last.item.status, "completed");
    assert.equal(last.item.detail.type, "sub_agent");
    assert.equal(last.item.detail.childSessionId, childId);
  }
  assertLinked("history-call", subagentId);

  const workerOpen = events.find((e) => e.type === "session.opened" && e.sessionId === workerId);
  assert.ok(workerOpen?.type === "session.opened");
  assert.equal(workerOpen.parentSessionId, "s");
  assert.equal(workerOpen.restoration, "parent");

  // ACP define_subagent redaction in parent timeline too
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "def-msg",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "EMIT_DEFINE_SUBAGENT" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.sessionId === "s" && e.state === "completed");
  assert.equal(JSON.stringify(events).includes("TOP_SECRET_SYSTEM_PROMPT"), false);

  // Toggle local activity off -> new swarm worker added while off is NOT emitted
  setEnabled(false);
  await waitFor(events, e => e.type === "session.closed" && e.sessionId === workerId);
  const countBeforeWorker2 = events.length;
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Demo Swarm",
      members: {
        builder: { conversation_id: workerId, role: "author", phase: "working", killed: false },
        qa: { conversation_id: worker2Id, role: "verifier", phase: "working", killed: false },
      },
    }),
  );
  appendFileSync(
    rootTranscript,
    JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-21T03:00:05Z", content: "After disable" }) + "\n",
  );
  await sleep(350);
  assert.equal(events.slice(countBeforeWorker2).some((e) => "sessionId" in e && e.sessionId === worker2Id), false);

  setEnabled(true);
  await waitFor(events, e => e.type === "session.opened" && e.sessionId === worker2Id);
  const start = events.length;
  await conn.send({ type: "session.prompt", sessionId: "s", prompt: {
    clientMessageId: "live-msg", delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "LIVE_CHILD" }] },
  } });
  await waitFor(events, e => e.type === "timeline.item" && e.item.type === "tool_call" &&
    e.item.callId === "live-call", start);
  appendFileSync(rootTranscript, [
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: "Reviewer", Prompt: "Review" } }] },
    { type: "GENERIC", content: 'Created the following subagent:\n{"conversationId":"live-child"}' },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  await waitFor(events, e => e.type === "session.opened" && e.sessionId === "live-child" &&
    e.toolCallId === "live-call", start);
  writeFileSync(path.join(root, "release-call"), "");
  await waitFor(events, e => e.type === "session.turn" && e.sessionId === "s" && e.state === "completed", start);
  assertLinked("live-call", "live-child");

  // Close parent -> zero child events after session.closed
  await conn.send({ type: "session.close", requestId: "close-s", sessionId: "s" });
  await waitFor(events, (e) => e.type === "session.closed" && e.sessionId === "s");
  const parentClosedIdx = events.findIndex((e) => e.type === "session.closed" && e.sessionId === "s");
  assert.ok(parentClosedIdx >= 0);
  for (const id of ["live-child", workerId, worker2Id]) {
    assert.ok(events.slice(start, parentClosedIdx).some(e => e.type === "session.closed" && e.sessionId === id));
  }
  assert.equal(sessionRegistry.get("s"), undefined);
  await sleep(100);
  const afterCloseChild = events
    .slice(parentClosedIdx + 1)
    .filter((e) => "sessionId" in e && (e.sessionId === subagentId || e.sessionId === workerId || e.sessionId === worker2Id || e.sessionId === "live-child"));
  assert.deepEqual(afterCloseChild, []);
});

function createDelayedSessions(t: TestContext) {
  const root = makeTempRoot("provider-subagent-delay-");
  const connections: Awaited<ReturnType<ReturnType<typeof provider>["connect"]>>[] = [];
  const stores: ReturnType<typeof createFakeLocalActivityStore>["store"][] = [];
  t.after(async () => {
    try {
      const results = await Promise.allSettled(connections.map(conn => conn.close()));
      for (const store of stores) store.dispose();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const rootBrainDir = path.join(appDataDir, "brain", "native-root", ".system_generated");
  const swarmDir = path.join(rootBrainDir, "swarm");
  const workerId = "worker-delay-1111-2222-3333-444444444444";
  mkdirSync(swarmDir, { recursive: true });
  const setWorker = (id: string) => writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Delay Swarm",
      members: { builder: { conversation_id: id, role: "author", phase: "working", killed: false } },
    }),
  );
  setWorker(workerId);

  async function open(delayMs: number, sessionId: string, enabled = true) {
    const { store: localActivityStore, setEnabled } = createFakeLocalActivityStore(enabled);
    stores.push(localActivityStore);
    const conn = await provider({
      checkVersion: async () => "1.6.1",
      localActivityStore,
      subagentReadyDelayMs: delayMs,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: {
        command: process.execPath,
        args: [script],
        env: { PATH: process.env.PATH ?? "", ANTIGRAVITY_HOME: root },
      },
    });
    connections.push(conn);
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: "session.open",
      requestId: `open-${sessionId}`,
      sessionId,
      history: "replay",
      persistence: { version: 1, data: { sessionId: "native-root" } },
      config: { cwd: root, env: { ANTIGRAVITY_HOME: appDataDir }, settings: {}, mcpServers: {}, persist: true },
    });
    await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === sessionId);
    const prompt = (text: string) => conn.send({
      type: "session.prompt",
      sessionId,
      prompt: {
        clientMessageId: "flush-msg", delivery: "auto",
        input: { type: "message", content: [{ type: "text", text }] },
      },
    });
    return { conn, events, setEnabled, prompt };
  }
  return { open, workerId, setWorker, root };
}

test("provider delays child events past session.ready and cancels on early close", async t => {
  const { open, workerId } = createDelayedSessions(t);
  const delayed = await open(150, "s-delay");
  await sleep(25);
  const opened = (e: ProviderEvent) => e.type === "session.opened" && e.sessionId === workerId;
  assert.equal(delayed.events.some(opened), false);
  await waitFor(delayed.events, opened);

  const canceled = await open(150, "s-cancel");
  await canceled.conn.send({ type: "session.close", requestId: "close-cancel", sessionId: "s-cancel" });
  await waitFor(canceled.events, e => e.type === "session.closed" && e.sessionId === "s-cancel");
  await sleep(200);
  assert.equal(canceled.events.some(opened), false);
});

test("first prompt flushes readiness early and neutralizes summary commands on the wire", async t => {
  const { open, workerId, root } = createDelayedSessions(t);
  const { events, prompt } = await open(10000, "s-flush");
  await prompt("<chat-history-summary>/swarm</chat-history-summary>\n/swarm now");
  await waitFor(events, e => e.type === "session.opened" && e.sessionId === workerId);
  await waitFor(events, e => e.type === "session.turn" && e.sessionId === "s-flush" && e.state === "completed");
  assert.equal(readFileSync(path.join(root, "wire-prompt.txt"), "utf8"),
    "<chat-history-summary>／swarm</chat-history-summary>\n/swarm now");
});

// A re-enabled observer seeks past old child history, then opens the child
// before reading it. Wait for that read so the test exercises a populated buffer.
function watchBufferedWorker(t: TestContext) {
  const seeks = t.mock.method(JsonlFileReader.prototype, "seekToEnd");
  const reads = t.mock.method(JsonlFileReader.prototype, "readNewLines");
  return async () => {
    const deadline = Date.now() + 5000;
    while (!reads.mock.calls.some(read => seeks.mock.calls.some(seek => seek.this === read.this))) {
      assert.ok(Date.now() < deadline, "worker was not polled");
      await sleep(10);
    }
  };
}

for (const flush of ["timer", "prompt"]) {
  test(`off -> on -> off before readiness discards buffered worker events on ${flush}`, async t => {
    const { open, workerId } = createDelayedSessions(t);
    const { events, setEnabled, prompt } = await open(500, "s-off", false);
    const waitBuffered = watchBufferedWorker(t);
    setEnabled(true);
    await waitBuffered();
    setEnabled(false);
    if (flush === "prompt") {
      await prompt("Hello");
      await waitFor(events, e => e.type === "session.turn" && e.sessionId === "s-off" && e.state === "completed");
    } else {
      await sleep(550);
    }
    assert.deepEqual(events.filter(e => "sessionId" in e && e.sessionId === workerId), []);
  });
}

test("on -> off -> on before readiness publishes only the latest worker generation", async t => {
  const { open, workerId, setWorker } = createDelayedSessions(t);
  const { events, setEnabled } = await open(500, "s-reenabled", false);
  const waitBuffered = watchBufferedWorker(t);
  setEnabled(true);
  await waitBuffered();
  setEnabled(false);
  setWorker("worker-new");
  setEnabled(true);
  await waitFor(events, e => e.type === "session.opened" && e.sessionId === "worker-new");
  assert.deepEqual(events.filter(e => "sessionId" in e && e.sessionId === workerId), []);
  assert.equal(events.filter(e => e.type === "session.opened" && e.sessionId === "worker-new").length, 1);
});
