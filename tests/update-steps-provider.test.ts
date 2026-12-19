import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import * as acp from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";

// Distinguish the two pinned test suites independently of the rows being asserted.
const current = "parseMcpToolName" in acp;

async function setup(t: test.TestContext, restore = false, recovery = false, loadScenario = "") {
  const c = await provider({ checkVersion: async () => "1.6.0",
    limits: { startup: 3000, cancel: 250, stall: 150 }, recovery: { enabled: recovery, backoffBaseMs: 0 },
  }).connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"],
    launch: { command: process.execPath, args: [fileURLToPath(new URL("./update-steps-fixture.mjs", import.meta.url))], env: { LOAD_SCENARIO: loadScenario } } });
  t.after(() => c.close());
  const events: ProviderEvent[] = [];
  c.onEvent(event => events.push(event));
  const wait = async (from: number, predicate: (e: ProviderEvent) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const event = events.slice(from).find(predicate);
      if (event) return event;
      await sleep(10);
    }
    assert.fail("Expected SDK event; got " + events.slice(from).map(e => e.type).join(", "));
  };
  await c.send({ type: "session.open", sessionId: "s", requestId: "open", history: restore ? "replay" : "skip",
    ...(restore && { persistence: { version: 1, data: { sessionId: "native" } } }),
    config: { cwd: tmpdir(), env: {}, mcpServers: {}, settings: {}, persist: true } });
  await wait(0, e => e.type === "session.ready");
  const send = async (action: string) => {
    const from = events.length;
    await c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: action, delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: action }] } } });
    return from;
  };
  const complete = async (action: string) => {
    const from = await send(action);
    await wait(from, e => e.type === "session.turn" && e.state === "completed");
    return events.slice(from);
  };
  return { c, events, wait, send, complete };
}

const todos = (events: ProviderEvent[]) => events.flatMap(e =>
  e.type === "timeline.item" && e.item.type === "todo" ? [e.item] : []);
const tools = (events: ProviderEvent[]) => events.flatMap(e =>
  e.type === "timeline.item" && e.item.type === "tool_call" ? [e.item] : []);
const notices = (events: ProviderEvent[]) => events.flatMap(e => e.type === "session.notice" ? [e.notice.id] : []);

test("Stop after an autonomous post-load step never times out the immediate next turn", async t => {
  const h = await setup(t, true, false, "orphan");
  await h.wait(0, e => e.type === "timeline.item" && e.item.type === "assistant_message");
  assert.equal(tools(h.events).some(item => item.callId === "autonomous"), !current);
  for (const action of ["wait-first", "wait-next"]) {
    const from = await h.send(action);
    await h.wait(from, e => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === action);
    if (action === "wait-next") {
      await sleep(650); // more than two wire cancellation deadlines
      assert.ok(!h.events.some(e => e.type === "session.runtime_failed" || e.type === "session.closed" ||
        (e.type === "session.turn" && e.state === "failed")));
    }
    await h.c.send({type:"session.interrupt", sessionId:"s", requestId:action});
    await h.wait(from, e => e.type === "request.completed" && e.requestId === action);
    await h.wait(from, e => e.type === "session.turn" && e.state === "canceled");
  }
  assert.equal((await h.complete("text")).some(e => e.type === "session.runtime_failed"), false);
});

test("a sparse post-load todo terminal cannot retire another native session's live command", async t => {
  const h = await setup(t, true, true, "collision");
  await h.wait(0, e => e.type === "timeline.item" && e.item.type === "assistant_message");
  assert.deepEqual(tools(h.events).filter(item => item.callId === "dup").map(item => item.status), ["running", "completed"]);
  assert.equal(todos(h.events).length, current ? 1 : 0);
  const from = await h.send("silent");
  await h.wait(from, e => e.type === "session.turn" && e.state === "started");
  await sleep(650);
  assert.deepEqual(notices(h.events), []);
  assert.ok(!h.events.slice(from).some(e => e.type === "session.turn" && e.state !== "started"));
});

test("live and replay merge sparse update_steps, share the ACP plan ID and can clear it", async t => {
  const h = await setup(t, true);
  for (const rows of [h.events.slice(), await h.complete("mixed")]) {
    const plans = todos(rows);
    assert.ok(plans.every(plan => plan.id === "acp-plan"));
    assert.equal(plans[0].items[0].text, "Native step");
    if (current) {
      assert.equal(plans.length, 3);
      assert.deepEqual(plans[1].items, [
        { id: '["Work",1]', text: "Work", completed: false, status: "in_progress" },
        { id: '["Work",2]', text: "Work", completed: true, status: "completed" },
      ]);
      assert.deepEqual(plans[2].items, []);
      assert.deepEqual(tools(rows), []);
    } else {
      assert.equal(plans.length, 1);
      assert.equal(tools(rows).filter(item => item.status === "completed").length, 2);
      assert.ok(tools(rows).some(item => item.status === "running"));
    }
  }
});

test("only actual todo replacements suppress tool-only notices; failed and malformed calls fall back", async t => {
  const h = await setup(t);
  const native = await h.complete("native-plan");
  assert.equal(todos(native).length, 1);
  assert.deepEqual(notices(native), []);
  for (const action of ["only", "text", "late-name", "other-tool", "follow-up", "failed", "malformed"]) {
    const rows = await h.complete(action);
    const mapped = current && action !== "failed" && action !== "malformed";
    assert.equal(todos(rows).length, mapped ? 1 : 0, action);
    const steps = tools(rows).filter(item => item.callId === action);
    if (!mapped || action === "late-name") {
      assert.equal(steps.at(-1)?.status, action === "failed" ? "failed" : "completed", action);
      if (current && !mapped) assert.equal(steps.length, 1, "only the fallback terminal is visible");
    } else assert.deepEqual(steps, []);
    assert.deepEqual(notices(rows), mapped && action !== "other-tool" ? [] : ["antigravity-tool-only"], action);
  }
});

test("an unfinished hidden step settles at end_turn; baseline keeps its ordinary running row", async t => {
  const h = await setup(t);
  const from = await h.send("unfinished");
  if (!current) {
    await h.wait(from, e => e.type === "timeline.item" && e.item.type === "tool_call" && e.item.status === "running");
    await sleep(300);
    assert.ok(!h.events.some(e => e.type === "session.turn" && e.state !== "started"));
    return;
  }
  await h.wait(from, e => e.type === "session.turn" && e.state === "completed");
  assert.deepEqual(tools(h.events), []);
  assert.deepEqual(notices(h.events), ["antigravity-empty"], "suppression alone is not output");
  const late = await h.complete("late-echo");
  assert.equal(todos(late).length, 1);
  assert.deepEqual(notices(late), ["antigravity-empty"], "a retired step is not this turn's reply");
  await stopTwice(h);
});

async function stopTwice(h: Awaited<ReturnType<typeof setup>>) {
  for (const id of ["hold-1", "hold-2"]) {
    const from = await h.send(id);
    await h.wait(from, e => e.type === "timeline.item" && e.item.type === "assistant_message");
    if (id === "hold-1") {
      await sleep(350); // Hidden is still open work until the SDK turn settles.
      assert.deepEqual(notices(h.events.slice(from)), []);
    }
    await h.c.send({ type: "session.interrupt", sessionId: "s", requestId: id });
    await h.wait(from, e => e.type === "session.turn" && e.state === "canceled");
    await h.wait(from, e => e.type === "request.completed" && e.requestId === id);
    await sleep(400);
    assert.ok(!h.events.some(e => e.type === "session.runtime_failed" || e.type === "session.closed"));
    assert.equal(tools(h.events.slice(from)).length === 0, current);
  }
}

test("Stop clears hidden cancel targets and recovery resumes only on the completed todo", async t => {
  const h = await setup(t, false, true);
  await stopTwice(h);
  const rows = await h.complete("silent");
  assert.deepEqual(rows.flatMap(e => e.type === "session.turn" ? [e.state] : []),
    ["started", "canceled", "started", "completed"]);
  const resumed = rows.findIndex(e => e.type === "session.notice" && e.notice.id === "antigravity-recovery-resumed");
  const native = rows.findIndex(e => e.type === "timeline.item" && e.item.type === "todo");
  assert.ok(resumed >= 0 && native >= 0);
  if (current) {
    assert.ok(resumed > native, "the hidden provisional call must not trigger resumed on unrelated plan traffic");
    assert.equal(todos(rows).length, 2);
    assert.deepEqual(notices(rows), ["antigravity-recovery-cancel", "antigravity-recovery-continuing", "antigravity-recovery-resumed"]);
  } else {
    assert.ok(resumed < native, "baseline running tool is genuine visible activity");
    assert.ok(notices(rows).includes("antigravity-tool-only"));
  }
});
