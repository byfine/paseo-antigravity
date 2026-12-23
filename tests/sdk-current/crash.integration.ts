import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../../server/provider.ts";

for (const scenario of ["idle", "question", "legacy-toggle"]) test(`current SDK crash recovery: ${scenario}`, async t => {
  const root = mkdtempSync(join(tmpdir(), "agy-current-crash-")), trace = join(root, "wire");
  const c = await provider({ checkVersion: async () => "1.6.1", crashRecovery: { enabled: true, backoffBaseMs: 0 } })
    .connect({ versions: [1], capabilities: ["prompt.message", "permission", "session.persistence"],
      launch: { command: process.execPath, args: [fileURLToPath(new URL("../crash-fixture.mjs", import.meta.url))],
        env: { SCENARIO: scenario, TRACE: trace, HOME: root } } });
  t.after(async () => { await c.close(); rmSync(root, { recursive: true, force: true }); });
  const events: ProviderEvent[] = [];
  c.onEvent(e => events.push(e));
  const wait = async (match: (e: ProviderEvent) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const e = events.find(match);
      if (e) return e;
      await sleep(10);
    }
    throw new Error("Missing event: " + events.map(e => e.type).join(","));
  };
  await c.send({ type: "session.open", requestId: "open", sessionId: "s", history: "skip",
    config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true } });
  await wait(e => e.type === "session.ready");
  if (scenario === "idle") {
    const end = await wait(e => e.type === "session.closed");
    assert.ok(end.type === "session.closed" && !end.error);
    assert.ok(!events.some(e => e.type === "session.runtime_failed" || e.type === "session.notice"));
    assert.doesNotMatch(readFileSync(trace, "utf8"), /session\/load/);
    return;
  }
  await c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "one", delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "start" }] } } });
  if (scenario === "legacy-toggle") {
    // On 0.22 the same key may become the generic adapter's auto-approval
    // switch if the option disappears from the CLI's next mode catalog.
    assert.ok(events.some(e => e.type === "session.config" &&
      e.config.settings?.some(s => s.id === "auto_accept" && s.value === true)));
    await wait(e => e.type === "session.closed");
    assert.deepEqual(events.flatMap(e => e.type === "session.turn" ? [e.state] : []), ["started", "failed"]);
    assert.doesNotMatch(readFileSync(trace, "utf8"), /session\/load/);
    return;
  }
  // 0.22 declines out-of-turn elicitation itself, unlike request_permission.
  await wait(e => e.type === "session.notice" && e.notice.id === "antigravity-crash-manual");
  await wait(e => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("declined during load"));
  assert.ok(!events.some(e => e.type === "session.permission"));
  assert.equal(readFileSync(trace, "utf8").match(/session\/prompt/g)?.length, 1);
  await c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "ask", delivery: "auto",
    input: { type: "message", content: [{ type: "text", text: "ask" }] } } });
  const q = await wait(e => e.type === "session.permission");
  assert.ok(q.type === "session.permission" && q.request.kind === "question" && q.sessionId === "s");
  assert.notEqual(q.request.id, "elicitation:1");
  await c.send({ type: "session.permission", sessionId: "s", permissionId: q.request.id, response: { behavior: "deny" } });
  await wait(e => e.type === "session.permission_resolved" && e.permissionId === q.request.id);
  await wait(e => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("answered"));
  assert.equal(readFileSync(trace, "utf8").match(/session\/prompt/g)?.length, 2);
});
