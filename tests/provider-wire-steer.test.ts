import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { AsyncResource } from "node:async_hooks";
import { provider } from "../server/provider.ts";
import { createTransport } from "../server/transport.ts";
import { WireSteer } from "../server/wire-steer.ts";
import { SessionRegistry } from "../server/session-registry.ts";

function makeTempRoot(prefix: string): string {
  const base = path.resolve(".tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

function createFixtureScript(dir: string): string {
  const scriptPath = path.join(dir, "fixture.mjs");
  const logPath = path.join(dir, "wire-log.jsonl");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
import { appendFileSync, existsSync } from "node:fs";

const logPath = ${JSON.stringify(logPath)};
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + "\\n");

let activePromptId = null;
let mode = null;
let predecessor = null;
let timerHandle = null;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log({ id: m.id, method: m.method, params: m.params });
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") {
    return reply({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
    });
  }
  if (m.method === "session/new") {
    reply({
      sessionId: "native-root",
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/load") {
    reply({
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") {
    if (timerHandle) clearTimeout(timerHandle);
    return reply({});
  }
  if (m.method === "session/cancel") {
    if (mode === "stop-race") {
      // FinishSteer wins the race, but the new owner never answers Stop.
      return send({ id: predecessor, result: { stopReason: "end_turn" } });
    }
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt.filter((p) => p.type === "text").map((p) => p.text).join("\\n");
    if (text === "HOLD_OPEN") {
      mode = "hold";
      activePromptId = m.id;
      update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on workers" } });
      return;
    }
    if (text === "HOLD_OPEN_ERROR") {
      mode = "hold-error";
      activePromptId = m.id;
      update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Holding" } });
      return;
    }
    if (text === "DEFERRED_HOLD") {
      update("native-root", { sessionUpdate: "tool_call", toolCallId: "job", title: "run_command",
        name: "run_command", kind: "execute", status: "in_progress" });
      return reply({ stopReason: "end_turn" });
    }
    if (text === "DEFERRED_SCHEDULE") {
      mode = "deferred";
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "sched-1",
        name: "schedule",
        title: "Schedule",
        kind: "execute",
        rawInput: { DurationSeconds: 1, TimerCondition: "any" },
        status: "in_progress",
      });
      reply({ stopReason: "end_turn" });
      timerHandle = setTimeout(() => {
        update("native-root", {
          sessionUpdate: "tool_call_update",
          toolCallId: "sched-1",
          status: "completed",
          rawOutput: "done",
        });
      }, 250);
      return;
    }
    if (text === "EMIT_DEFINE_SUBAGENT") {
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "def-1",
        name: "define_subagent",
        title: "define_subagent",
        rawInput: {
          Name: "Helper",
          Description: "Safe helper",
          SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT",
        },
        status: "completed",
        rawOutput: { content: "TOP_SECRET_SYSTEM_PROMPT" },
      });
      update("native-root", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Defined" },
      });
      return reply({ stopReason: "end_turn" });
    }
    if (activePromptId !== null && mode === "hold-error") {
      send({ id: m.id, error: { code: -32000, message: "steer denied" } });
      const prev = activePromptId;
      activePromptId = null;
      mode = null;
      return setTimeout(() => send({ id: prev, result: { stopReason: "end_turn" } }), 20);
    }
    if (activePromptId !== null && mode === "hold") {
      // Exact agy acp 1.6.1 wire steer contract: FinishSteer resolves predecessor
      // with end_turn and transfers live stream ownership to the new wire prompt.
      const prev = activePromptId;
      activePromptId = m.id;
      if (text === "STOP_RACE") {
        mode = "stop-race";
        predecessor = prev;
        return update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Steer pending" } });
      }
      if (text === "EXIT") process.exit(1);
      if (text === "LATE_HANDOFF") {
        update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Awaiting release" } });
        const gate = setInterval(() => {
          if (!existsSync(logPath + ".release")) return;
          clearInterval(gate);
          send({ id: prev, result: { stopReason: "end_turn" } });
          setTimeout(() => {
            update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Late owner reply" } });
            reply({ stopReason: "end_turn" });
            activePromptId = null;
          }, 60);
        }, 10);
        return;
      }
      send({ id: prev, result: { stopReason: "end_turn" } });
      if (text === "OWNER_ERROR") {
        activePromptId = null;
        return send({ id: m.id, error: { code: -32001, message: "PRIVATE_MESSAGE", data: { token: "PRIVATE_DATA" } } });
      }
      setTimeout(() => {
        if (!activePromptId) return;
        update("native-root", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steered reply: " + text },
        });
        const owner = activePromptId;
        activePromptId = null;
        mode = null;
        send({ id: owner, result: { stopReason: "end_turn" } });
      }, 30);
      return;
    }
    update("native-root", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Normal reply: " + text },
    });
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

function readWireLog(dir: string): Array<{ id?: unknown; method?: string; params?: Record<string, unknown> }> {
  const raw = path.join(dir, "wire-log.jsonl");
  return raw
    ? requireText(raw)
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> })
    : [];
}

const requireText = (filePath: string) => readFileSync(filePath, "utf8");

test("provider intercepts open-prompt steer on the wire without session/cancel and falls back for errors and non-text blocks", async (t) => {
  const root = makeTempRoot("provider-steer-");
  let conn: Awaited<ReturnType<ReturnType<typeof provider>["connect"]>> | undefined;
  t.after(async () => {
    try {
      await conn?.close();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const script = createFixtureScript(root);

  conn = await provider({
    checkVersion: async () => "1.6.1",
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.command", "prompt.steer", "prompt.image", "session.persistence"],
    launch: {
      command: process.execPath,
      args: [script],
      env: { PATH: process.env.PATH ?? "" },
    },
  });


  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: false },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");

  // 1) Happy-path wire steer on an open prompt
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const started = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started");
  assert.ok(started.type === "session.turn");

  const steerFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-1",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Redirect now" }] },
    },
  });

  const userMsg = await waitFor(
    events,
    (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.clientMessageId === "steer-1",
    steerFrom,
  );
  const receipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-1",
    steerFrom,
  );
  assert.ok(receipt.type === "session.prompt_result");
  assert.deepEqual(receipt.result, { type: "steer", turnId: started.turnId });
  assert.ok(userMsg.type === "timeline.item" && userMsg.item.type === "user_message");
  assert.equal(userMsg.item.text, "Redirect now");

  const completed = await waitFor(
    events,
    (e) => e.type === "session.turn" && e.state === "completed",
    steerFrom,
  );
  assert.ok(completed.type === "session.turn");
  const wireAfterHappy = readWireLog(root);
  assert.equal(wireAfterHappy.some((entry) => entry.method === "session/cancel"), false);
  assert.equal(
    wireAfterHappy.some((entry) => entry.method === "session/prompt" && entry.id === "agy-steer:1"),
    true,
  );
  assert.ok(
    events
      .slice(steerFrom)
      .some((e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("Steered reply: Redirect now")),
  );

  // 2) Wire steer error emits failed prompt_result cleanly
  const errFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m2",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN_ERROR" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", errFrom);
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-err",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Will fail" }] },
    },
  });
  const errReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-err",
    errFrom,
  );
  assert.ok(errReceipt.type === "session.prompt_result" && errReceipt.result.type === "failed");
  assert.match(errReceipt.result.error.message, /code -32000/);
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", errFrom);

  // 3) Image + text steer stays on wire steer with image block intact
  const imgFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m3",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const imgTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", imgFrom);
  assert.ok(imgTurn.type === "session.turn");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-img",
      delivery: "steer",
      input: {
        type: "message",
        content: [
          { type: "text", text: "See image" },
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
      },
    },
  });
  const imgReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-img",
    imgFrom,
  );
  assert.ok(imgReceipt.type === "session.prompt_result");
  assert.deepEqual(imgReceipt.result, { type: "steer", turnId: imgTurn.turnId });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", imgFrom);
  const wireAfterImg = readWireLog(root);
  const imgWire = wireAfterImg.find(
    (entry) =>
      typeof entry.id === "string" &&
      entry.id.startsWith("agy-steer:") &&
      Array.isArray(entry.params?.prompt) &&
      entry.params.prompt.some((b: Record<string, unknown>) => b.type === "image"),
  );
  assert.ok(imgWire, "expected image block in wire steer session/prompt");
  assert.deepEqual(imgWire.params?.prompt, [
    { type: "text", text: "See image" },
    { type: "image", data: "AA==", mimeType: "image/png" },
  ]);
  assert.equal(wireAfterImg.some((entry) => entry.method === "session/cancel"), false);

  // 4) Slash command steer stays on wire steer
  const cmdFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m4",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const cmdTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", cmdFrom);
  assert.ok(cmdTurn.type === "session.turn");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-cmd",
      delivery: "steer",
      input: { type: "command", name: "status", arguments: "brief" },
    },
  });
  const cmdReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-cmd",
    cmdFrom,
  );
  assert.ok(cmdReceipt.type === "session.prompt_result");
  assert.deepEqual(cmdReceipt.result, { type: "steer", turnId: cmdTurn.turnId });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", cmdFrom);
  const wireAfterCmd = readWireLog(root);
  assert.equal(
    wireAfterCmd.some(
      (entry) =>
        typeof entry.id === "string" &&
        entry.id.startsWith("agy-steer:") &&
        JSON.stringify(entry.params?.prompt) === JSON.stringify([{ type: "text", text: "/status brief" }]),
    ),
    true,
  );

  // 5) Back-to-back rapid steers serialize onto wire steer with zero session/cancel
  const rapidFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m5",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const rapidTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", rapidFrom);
  assert.ok(rapidTurn.type === "session.turn");
  const steersBeforeRapid = readWireLog(root).filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  ).length;
  await Promise.all([
    conn.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "steer-r1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Rapid 1" }] },
      },
    }),
    conn.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "steer-r2",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Rapid 2" }] },
      },
    }),
  ]);
  const r1 = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-r1", rapidFrom);
  const r2 = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-r2", rapidFrom);
  assert.ok(r1.type === "session.prompt_result" && r1.result.type === "steer");
  assert.ok(r2.type === "session.prompt_result" && r2.result.type === "steer");
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", rapidFrom);
  const wireAfterRapid = readWireLog(root);
  const steersAfterRapid = wireAfterRapid.filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  ).length;
  assert.equal(steersAfterRapid, steersBeforeRapid + 2);
  assert.equal(wireAfterRapid.some((entry) => entry.method === "session/cancel"), false);
});

async function heldTurn(t: TestContext, capabilities = ["prompt.message", "prompt.steer"], options: {
  runAcpProvider?: typeof runAcpProvider;
  createTransport?: typeof createTransport;
  sessionRegistry?: SessionRegistry;
  initial?: string;
} = {}) {
  const { initial = "HOLD_OPEN", ...overrides } = options;
  const root = makeTempRoot("provider-held-");
  let conn: Awaited<ReturnType<ReturnType<typeof provider>["connect"]>> | undefined;
  t.after(async () => {
    try {
      await conn?.close();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const script = createFixtureScript(root);
  conn = await provider({
    checkVersion: async () => "1.6.1",
    limits: { startup: 5000, cancel: 300 },
    ...overrides,
  }).connect({
    versions: [1],
    capabilities,
    launch: { command: process.execPath, args: [script], env: { PATH: process.env.PATH ?? "" } },
  });
  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));
  const open = async (sessionId: string) => {
    const from = events.length;
    await conn.send({
      type: "session.open", requestId: "open-" + sessionId, sessionId, history: "skip",
      config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: false },
    });
    await waitFor(events, e => e.type === "session.ready" && e.sessionId === sessionId, from);
    await conn.send({
      type: "session.prompt", sessionId,
      prompt: {
        clientMessageId: "initial", delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: initial }] },
      },
    });
    await waitFor(events, e => e.type === "timeline.item" && e.sessionId === sessionId &&
      e.item.type === (initial === "HOLD_OPEN" ? "assistant_message" : "tool_call"), from);
  };
  await open("s");
  const steer = (text: string, clientMessageId = "steer", sessionId = "s") => conn.send({
    type: "session.prompt", sessionId,
    prompt: {
      clientMessageId, delivery: "steer",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  });
  const receipt = () => events.find(e => e.type === "session.prompt_result" && e.clientMessageId === "steer");
  return { root, conn, events, steer, receipt, open };
}

function assertFailedOnce(events: ProviderEvent[], clientMessageId: string) {
  const receipts = events.filter(e => e.type === "session.prompt_result" && e.clientMessageId === clientMessageId);
  assert.equal(receipts.length, 1);
  const [receipt] = receipts;
  assert.ok(receipt.type === "session.prompt_result" && receipt.result.type === "failed");
  assert.ok(!events.some(e => e.type === "timeline.item" && e.item.type === "user_message" &&
    e.item.clientMessageId === clientMessageId));
}

test("transport exit settles the active and queued steer once per ID, including duplicate admission", async t => {
  const { events, steer, root } = await heldTurn(t);
  await Promise.all([steer("EXIT"), steer("EXIT"), steer("PRIVATE_QUEUED", "queued")]);
  await waitFor(events, e => e.type === "session.runtime_failed" || e.type === "session.closed");
  assertFailedOnce(events, "steer");
  assertFailedOnce(events, "queued");
  assert.equal(readWireLog(root).filter(e => e.method === "session/prompt").length, 2);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_QUEUED/);
});

test("transport replacement settles before the old steer resolves and ignores its late success", async t => {
  let replace!: () => unknown;
  const shim: typeof runAcpProvider = options => {
    const connect = options.connector!;
    return runAcpProvider({ ...options, command: undefined, connector: async () => {
      // Re-enter only the public connector in this same open's async context.
      replace = AsyncResource.bind(connect);
      return connect();
    } });
  };
  const { root, events, steer } = await heldTurn(t, undefined, { runAcpProvider: shim });
  const sent = steer("LATE_HANDOFF");
  await waitFor(events, e => e.type === "timeline.item" && e.item.type === "assistant_message" &&
    e.item.text.includes("Awaiting release"));
  await replace();
  assertFailedOnce(events, "steer");
  await sent;
  writeFileSync(path.join(root, "wire-log.jsonl.release"), "");
  await waitFor(events, e => e.type === "session.turn" && e.state === "completed");
  assertFailedOnce(events, "steer");
});

test("pending steer IDs deduplicate on one transport but remain independent across sessions", async t => {
  const { root, events, steer, open } = await heldTurn(t);
  await open("other");
  const first = steer("LATE_HANDOFF");
  await waitFor(events, e => e.type === "timeline.item" && e.item.type === "assistant_message" &&
    e.item.text.includes("Awaiting release"));
  assert.equal(steer("duplicate"), first);
  await steer("separate", "steer", "other");
  const receipts = () => events.flatMap(e => e.type === "session.prompt_result" && e.clientMessageId === "steer"
    ? [[e.sessionId, e.result.type]] : []);
  assert.deepEqual(receipts(), [["other", "steer"]]);
  writeFileSync(path.join(root, "wire-log.jsonl.release"), "");
  await first;
  assert.deepEqual(receipts(), [["other", "steer"], ["s", "steer"]]);
  assert.equal(readWireLog(root).filter(e => e.method === "session/prompt").length, 4);
});

type Publish = (event: ProviderEvent) => void;
function interceptEvents(wrap: (publish: Publish) => Publish): typeof runAcpProvider {
  return options => {
    const sdk = runAcpProvider(options);
    return { ...sdk, async connect(request) {
      const core = await sdk.connect(request);
      return { ...core, onEvent: listener => core.onEvent(wrap(listener)) };
    } };
  };
}

test("a delayed SDK close blocks reuse even after transport cleanup, then permits wire steer", async t => {
  const registry = new SessionRegistry();
  const delayed: Array<() => void> = [];
  const { conn, events, open, steer, receipt } = await heldTurn(t, undefined, {
    sessionRegistry: registry,
    runAcpProvider: interceptEvents(publish => e => {
      if (e.type === "session.closed" || (e.type === "request.completed" && e.requestId === "close"))
        delayed.push(AsyncResource.bind(() => publish(e)));
      else publish(e);
    }),
  });
  await conn.send({ type: "session.close", requestId: "close", sessionId: "s" });
  // 0.17.3 already dropped the session while agy is still closing.
  await assert.rejects(open("s"), /Session already exists: s/);
  for (let i = 0; i < 200 && delayed.length < 2; i++) await sleep(10);
  assert.equal(delayed.length, 2);
  // Both SDKs now consider the ID free, but the provider has not seen the close.
  await assert.rejects(open("s"), /Session already exists: s/);
  delayed.forEach(deliver => deliver());
  assert.equal(registry.get("s"), undefined);
  await open("s");
  assert.ok(registry.get("s"));
  assert.equal(events.filter(e => e.type === "session.opened").length, 2);
  await steer("new owner");
  const result = receipt();
  assert.ok(result?.type === "session.prompt_result" && result.result.type === "steer");
});

test("late terminal events from an old transport cannot retire a reopened session or its steer", async t => {
  const registry = new SessionRegistry();
  let late!: Publish;
  const { conn, events, root, open, steer } = await heldTurn(t, undefined, {
    sessionRegistry: registry,
    runAcpProvider: interceptEvents(publish => e => {
      // Model a failed close after process exit, with terminal notifications
      // arriving later in the old close's async context.
      if (e.type === "session.closed") late = AsyncResource.bind(publish);
      else if (e.type === "request.completed" && e.requestId === "close")
        publish({ type: "request.failed", requestId: e.requestId, error: { message: "close failed" } });
      else publish(e);
    }),
  });
  await conn.send({ type: "session.close", sessionId: "s", requestId: "close" });
  await waitFor(events, e => e.type === "request.failed" && e.requestId === "close");
  assert.equal(registry.get("s"), undefined);
  await open("s");
  const from = events.length;
  const sent = steer("LATE_HANDOFF");
  await waitFor(events, e => e.type === "timeline.item" && e.item.type === "assistant_message" &&
    e.item.text.includes("Awaiting release"), from);
  late({ type: "session.runtime_failed", sessionId: "s", error: { message: "old failure" } });
  late({ type: "session.closed", sessionId: "s" });
  assert.ok(registry.get("s"));
  assert.ok(!events.slice(from).some(e => e.type === "session.closed" || e.type === "session.runtime_failed"));
  assert.equal(steer("duplicate"), sent);
  writeFileSync(path.join(root, "wire-log.jsonl.release"), "");
  await sent;
  assert.deepEqual(events.slice(from).flatMap(e => e.type === "session.prompt_result" ? [e.result.type] : []), ["steer"]);
});

test("late notices and failures cannot overwrite a reopened session's diagnostics", async t => {
  let callbacks!: { notice(message: string): void; fail(message: string): void };
  let publish!: Publish;
  const { conn, events, open } = await heldTurn(t, undefined, {
    runAcpProvider: interceptEvents(listener => (publish = listener)),
    createTransport(...args) {
      if (args[1].sessionId === "s") callbacks = { notice: args[2], fail: args[4]! };
      return createTransport(...args);
    },
  });
  const old = callbacks;
  await conn.send({ type: "session.close", sessionId: "s", requestId: "close" });
  await waitFor(events, e => e.type === "session.closed");
  await open("s");
  assert.notEqual(old, callbacks);
  const from = events.length;
  old.notice("old notice");
  old.fail("old failure");
  callbacks.notice("new notice");
  callbacks.fail("new failure");
  // A generic SDK error must be enriched only with the current transport's diagnosis.
  publish({ type: "session.runtime_failed", sessionId: "s", error: { message: "Connection closed" } });
  const failure = await waitFor(events, e => e.type === "session.runtime_failed", from);
  assert.ok(failure.type === "session.runtime_failed");
  assert.equal(failure.error.message, "new failure");
  assert.deepEqual(events.slice(from).flatMap(e => e.type === "session.notice" ? [e.notice.title] : []), ["new notice"]);
});

test("ordinary SDK retirement forwards the replacement failure after session.closed", async t => {
  const { conn, events, steer } = await heldTurn(t, undefined, { initial: "DEFERRED_HOLD" });
  await sleep(60); // SDK drains tool notifications before entering deferred mode.
  await steer("HOLD_OPEN");
  await waitFor(events, e => e.type === "timeline.item" && e.item.type === "assistant_message" &&
    e.item.text.includes("Waiting on workers"));
  await conn.send({ type: "session.prompt", sessionId: "s", prompt: {
    clientMessageId: "replacement", delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "manual" }] },
  } });
  const closed = await waitFor(events, e => e.type === "session.closed" && e.sessionId === "s");
  const failed = await waitFor(events, e => e.type === "session.prompt_result" && e.clientMessageId === "replacement");
  assert.ok(failed.type === "session.prompt_result" && failed.sessionId === "s");
  assert.ok(events.indexOf(closed) < events.indexOf(failed));
  assertFailedOnce(events, "replacement");
});

test("unexpected steer rejection produces a safe failed receipt", async t => {
  const { events, steer } = await heldTurn(t);
  t.mock.method(WireSteer.prototype, "begin", () => { throw new Error("PRIVATE_EXCEPTION"); });
  await steer("PRIVATE_PROMPT");
  assertFailedOnce(events, "steer");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});

test("provider shutdown releases the sender without publishing a late receipt", async t => {
  const { conn, events, steer, receipt } = await heldTurn(t);
  const sent = steer("LATE_HANDOFF");
  await waitFor(events, e => e.type === "timeline.item" && e.item.type === "assistant_message" &&
    e.item.text.includes("Awaiting release"));
  await Promise.all([conn.close(), sent]);
  assert.equal(receipt(), undefined);
});

test("5s steer timeout fails only its receipt; a late handoff continues the original SDK turn", async t => {
  const { root, events, steer, receipt } = await heldTurn(t);
  const start = Date.now();
  await steer("LATE_HANDOFF");
  assert.ok(Date.now() - start >= 5000);
  const result = receipt();
  assert.ok(result?.type === "session.prompt_result" && result.result.type === "failed");
  assert.match(result.result.error.message, /timed out/);
  writeFileSync(path.join(root, "wire-log.jsonl.release"), "");
  const end = await waitFor(events, e => e.type === "session.turn" && e.state === "completed");
  const late = events.findIndex(e => e.type === "timeline.item" && e.item.type === "assistant_message" &&
    e.item.text.includes("Late owner reply"));
  assert.ok(late > events.indexOf(result) && late < events.indexOf(end));
  assert.equal(events.filter(e => e.type === "session.turn").length, 2);
  assert.equal(events.filter(e => e.type === "session.prompt_result" && e.clientMessageId === "steer").length, 1);
});

test("Stop before handoff keeps the cancel deadline on a hung new owner", async t => {
  const { events, conn, steer, receipt } = await heldTurn(t);
  const pending = steer("STOP_RACE");
  await waitFor(events, e => e.type === "timeline.item" && e.item.type === "assistant_message" &&
    e.item.text.includes("Steer pending"));
  await conn.send({ type: "session.interrupt", sessionId: "s", requestId: "stop" });
  await pending;
  const result = receipt();
  assert.ok(result?.type === "session.prompt_result" && result.result.type === "failed");
  assert.match(result.result.error.message, /cancelled/);
  const failure = await waitFor(events, e => e.type === "session.runtime_failed");
  assert.ok(failure.type === "session.runtime_failed");
  assert.match(failure.error.message, /cancel request/);
  assert.ok(!events.some(e => e.type === "session.turn" && e.state === "completed"));
});

test("owner RPC failure after handoff fails the turn with a safe code, not raw error details", async t => {
  const { events, steer, receipt } = await heldTurn(t);
  await steer("OWNER_ERROR");
  const result = receipt();
  assert.ok(result?.type === "session.prompt_result" && result.result.type === "steer");
  const failure = await waitFor(events, e => e.type === "session.turn" && e.state === "failed");
  assert.ok(failure.type === "session.turn" && failure.state === "failed");
  assert.match(failure.error?.message ?? "", /Steered prompt failed .*code -32001/);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});

for (const missing of ["prompt.steer", "prompt.image", "prompt.command", "unknown block"]) {
  test(`steer defers to SDK validation: ${missing}`, async t => {
    const { conn, root, events } = await heldTurn(t, ["prompt.message", "prompt.steer"].filter(c => c !== missing));
    const send = () => conn.send({
      type: "session.prompt", sessionId: "s",
      prompt: {
        clientMessageId: "steer", delivery: "steer",
        input: missing === "prompt.command" ? { type: "command", name: "help", arguments: "" } : {
          type: "message",
          content: [
            { type: "text", text: "fallback" },
            ...(missing === "prompt.image" ? [{ type: "image" as const, data: "AA==", mimeType: "image/png" }] :
              missing === "unknown block" ? [{ type: "unknown", value: "PRIVATE" } as never] : []),
          ],
        },
      },
    });
    if (missing === "unknown block") {
      // 0.17 rejects unknown variants; newer SDKs may skip them and reject
      // the remaining prompt because the turn is not deferred.
      try {
        await send();
        const event = await waitFor(events, e => e.type === "session.prompt_result" && e.clientMessageId === "steer");
        assert.ok(event.type === "session.prompt_result" && event.result.type === "failed");
        assert.match(event.result.error.message, /deferred/);
      } catch (error) {
        assert.equal((error as Error).name, "ZodError");
      }
    } else {
      await assert.rejects(send, new RegExp(missing));
    }
    assert.equal(readWireLog(root).filter(entry => entry.method === "session/prompt").length, 1);
  });
}

test("deferred steer (openPrompts === 0) bypasses wire steer and passes through to core", async (t) => {
  const root = makeTempRoot("provider-deferred-steer-");
  let conn: Awaited<ReturnType<ReturnType<typeof provider>["connect"]>> | undefined;
  t.after(async () => {
    try {
      await conn?.close();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const script = createFixtureScript(root);
  conn = await provider({
    checkVersion: async () => "1.6.1",
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer", "session.persistence"],
    launch: { command: process.execPath, args: [script], env: { PATH: process.env.PATH ?? "" } },
  });


  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-d",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: false },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");

  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "d1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "DEFERRED_SCHEDULE" }] },
    },
  });
  await waitFor(events, (e) => e.type === "timeline.item" && e.item.type === "tool_call" && e.item.callId === "sched-1");
  await sleep(60); // prompt 1 already responded with end_turn; openPrompts === 0

  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "d-steer",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Follow up" }] },
    },
  });
  const receipt = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "d-steer");
  assert.ok(receipt.type === "session.prompt_result");
  const wireSteerFrames = readWireLog(root).filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  );
  assert.equal(wireSteerFrames.length, 0);
});
