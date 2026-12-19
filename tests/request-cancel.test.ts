import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import test from "node:test";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";

const requestId = "reused";
const catalog = { type: "catalog", requestId } as const;
const cancel = { type: "request.cancel", requestId } as const;
const stop = { type: "session.interrupt", requestId, sessionId: "s" } as const;

async function setup(t: test.TestContext, negotiated = true) {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  const admitted = { promise, resolve, reject };
  const sent: string[] = [];
  const replies: ((event: ProviderEvent) => void)[] = [];
  const events: ProviderEvent[] = [];
  let emit!: (event: ProviderEvent) => void;
  const core: ProviderConnection = {
    version: 1,
    capabilities: negotiated ? ["request.cancel"] : [],
    onEvent(listener) { emit = listener; return () => {}; },
    async send(input: ProviderInput | typeof cancel) {
      sent.push(input.type);
      if (input.type === "request.cancel") return admitted.promise;
      // As in the SDK, publish from the admitted operation's async context.
      replies.push(AsyncResource.bind(emit));
    },
    async close() {},
  };
  const c = await provider({
    checkVersion: async () => "1.5.20",
    runAcpProvider: () => ({ id: "mock", label: "mock", connect: async () => core }),
  }).connect({ versions: [1], capabilities: ["request.cancel"], launch: { command: "mock", args: [], env: {} } });
  t.after(() => c.close());
  c.onEvent(e => events.push(e));
  return { c, admitted, sent, events, replies, cancel: () => c.send(cancel as unknown as ProviderInput) };
}

test("cancel is negotiated, idempotent and tied to the original probe, not a reused Stop ID", async t => {
  const f = await setup(t);
  await f.c.send(catalog);
  const pending = f.cancel();
  await f.cancel();
  await assert.rejects(f.c.send(stop), /already in use/);
  f.replies[0]({ type: "catalog", requestId, catalog: { models: [], modes: [] } });
  await f.c.send(stop);
  f.admitted.resolve();
  await pending;
  await f.cancel();
  f.replies[0]({ type: "request.failed", requestId, error: { message: "late" } });
  await assert.rejects(f.c.send(catalog), /already in use/);
  assert.deepEqual(f.events, []);
  f.replies[1]({ type: "request.completed", requestId });
  await f.cancel();
  assert.deepEqual(f.sent, ["catalog", "request.cancel", "session.interrupt"]);
  assert.deepEqual(f.events, [{ type: "request.completed", requestId }]);
});

test("cancel without a terminal event frees the ID; old replies cannot finish a successor probe", async t => {
  const f = await setup(t);
  f.admitted.resolve();
  const list = { type: "sessions", requestId } as const;
  await f.c.send(list);
  await f.cancel();
  await f.cancel();
  await f.c.send(list);
  f.replies[0]({ ...list, sessions: [] });
  await assert.rejects(f.c.send(stop), /already in use/);
  f.replies[1]({ ...list, sessions: [] });
  await f.cancel();
  assert.deepEqual(f.events, [{ ...list, sessions: [] }]);
  assert.deepEqual(f.sent, ["sessions", "request.cancel", "sessions"]);
});

test("unsupported or rejected cancel cannot release a probe; open and other controls are never cancelled", async t => {
  for (const negotiated of [false, true]) {
    const f = await setup(t, negotiated);
    await f.c.send(catalog);
    if (negotiated) {
      const pending = f.cancel();
      f.admitted.reject(new Error("rejected"));
      await assert.rejects(pending, /rejected/);
    } else await f.cancel();
    await assert.rejects(f.c.send(stop), /already in use/);
    f.replies[0]({ type: "catalog", requestId, catalog: { models: [], modes: [] } });
    await f.cancel();
    await f.c.send({ type: "session.open", requestId, sessionId: "s", history: "skip",
      config: { cwd: process.cwd(), env: {}, settings: {}, mcpServers: {}, persist: true } });
    await f.cancel();
    await assert.rejects(f.c.send(catalog), /already in use/);
    f.replies[1]({ type: "session.ready", requestId, sessionId: "s" });
    await f.c.send({ type: "session.configure", requestId, sessionId: "s", changes: {} });
    await f.cancel();
    await assert.rejects(f.c.send(stop), /already in use/);
    assert.equal(f.sent.filter(type => type === "request.cancel").length, Number(negotiated));
  }
});
