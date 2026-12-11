import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../../server/provider.ts";

async function setup() {
  const c = await provider({ checkVersion: async () => "1.5.26" }).connect({
    versions: [1], capabilities: ["prompt.message", "permission"],
    launch: { command: process.execPath, args: [fileURLToPath(new URL("./vendor-fixture.mjs", import.meta.url))],
      env: { PATH: process.env.PATH! } },
  });
  const events: ProviderEvent[] = [];
  c.onEvent(e => events.push(e));
  const wait = async (predicate: (e: ProviderEvent) => boolean, from = 0) => {
    for (const deadline = Date.now() + 5000;;) {
      const found = events.slice(from).find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error("Missing event: " + JSON.stringify(events.slice(from)));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const open = async () => {
    await c.send({ type: "session.open", requestId: "open", sessionId: "s", history: "skip",
      config: { cwd: tmpdir(), env: {}, settings: {}, mcpServers: {}, persist: false } });
    await wait(e => e.type === "session.ready");
  };
  const prompt = async (scenario: object) => {
    const from = events.length;
    await c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: crypto.randomUUID(), delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: JSON.stringify(scenario) }] } } });
    return from;
  };
  return { c, events, wait, open, prompt };
}

const cases = [
  { text: "Reply\n⚠ agent executor error: failed\n", error: "agent executor error: failed" },
  { text: "⚠️ failed to construct executor: failed", error: "failed to construct executor: failed" },
  { text: "agent executor error: failed", error: "agent executor error: failed" },
  { text: "> agent executor error: example" },
  { text: "Example:\n⚠ agent executor error: example\nExplanation" },
  { text: "agent executor error: failed", stopReason: "max_tokens" },
  { text: "agent executor error: failed", stopReason: "cancelled", canceled: true },
  { text: "agent executor error: failed", following: "thought" },
  { text: "" },
];
for (const scenario of cases) test(`current SDK turnEnd: ${JSON.stringify(scenario)}`, { timeout: 15000 }, async () => {
  const h = await setup();
  try {
    await h.open();
    const from = await h.prompt(scenario);
    const end = await h.wait(e => e.type === "session.turn" && e.state !== "started", from);
    assert.ok(end.type === "session.turn");
    assert.equal(end.state, scenario.error ? "failed" : scenario.canceled ? "canceled" : "completed");
    if (scenario.error) assert.equal(end.error?.message, scenario.error);
  } finally { await h.c.close(); }
});

test("current SDK publishes decorated catalog/config and filters relayed timeline but retains approval", { timeout: 15000 }, async () => {
  const h = await setup();
  try {
    await h.c.send({ type: "catalog", requestId: "cat", cwd: tmpdir() });
    const catalog = await h.wait(e => e.type === "catalog");
    assert.ok(catalog.type === "catalog");
    await h.open();
    const config = h.events.find(e => e.type === "session.config");
    assert.ok(config?.type === "session.config");
    for (const modes of [catalog.catalog.modes, config.config.modes]) {
      const read = (id: string) => modes.find(m => m.id === id) as { permissionTier?: string; isUnattended?: boolean; icon?: string };
      assert.equal(read("plan").permissionTier, "safe");
      assert.equal(read("auto").permissionTier, "dangerous");
      assert.equal(read("auto").isUnattended, false);
      assert.equal(read("full-access").permissionTier, "dangerous");
      assert.equal(read("custom").permissionTier, undefined);
    }
    assert.equal(config.config.mode, "default");
    const from = await h.prompt({ relay: true });
    const permission = await h.wait(e => e.type === "session.permission", from);
    assert.ok(permission.type === "session.permission");
    assert.deepEqual(permission.request.input, { Path: "/child" });
    await h.c.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: "allow" } });
    const end = await h.wait(e => e.type === "session.turn" && e.state !== "started", from);
    assert.ok(end.type === "session.turn" && end.state === "completed");
    const rows = h.events.slice(from);
    assert.equal(rows.some(e => e.type === "timeline.item" && e.item.type === "tool_call"), false);
    const messages = rows.flatMap(e => e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item] : []);
    assert.equal(new Set(messages.map(m => m.id)).size, 1, "relayed tool must not split the parent reply");
    assert.equal(messages.at(-1)?.text, "Parent reply");
    assert.equal(rows.some(e => e.type === "session.notice" && e.notice.id === "antigravity-tool-only"), false);
  } finally { await h.c.close(); }
});
