import test from "node:test";
import assert from "node:assert/strict";
import { SessionReopen, type Opened, type SessionOpen } from "../server/session-reopen.ts";
import type { ProviderConfigState } from "@getpaseo/plugin/server/provider";

const input: SessionOpen = { type: "session.open", requestId: "open", sessionId: "s", history: "replay",
  config: { cwd: "/work", env: { VAR: "original" }, mcpServers: { fixture: { type: "http", url: "http://localhost:4000", headers: { x: "original" } } },
    persist: true, mode: "default", settings: { stale: true }, model: "first", thinkingOption: "high", systemPrompt: "original",
    providerOptions: { stale: true }, ...{ wrap: ["wrapper"] as [string] } } };
const opened: Opened = { type: "session.opened", requestId: "open", sessionId: "s", cwd: "/work", restoration: "core",
  persistence: { version: 1, data: { sessionId: "native" } }, capabilities: ["session.persistence", "permission"] };
const config: ProviderConfigState = { mode: "plan", model: "second", models: [],
  modes: [{ id: "plan", label: "Plan" }], thinkingOptions: [], settings: [
    { type: "toggle", id: "fast", label: "Fast", value: false },
    { type: "select", id: "choice", label: "Choice", options: [], value: "selected" },
    { type: "select", id: "empty", label: "Removed", options: [], value: null },
  ] };

test("only confirmed persistent session.opened can grant load eligibility", () => {
  for (const data of [undefined, null, [], 42, {}, { sessionId: "   " }, { sessionId: 3 }]) {
    const cache = new SessionReopen({ ...input, persistence: opened.persistence });
    cache.commit(config);
    assert.equal(cache.confirm({ ...opened, persistence: data === undefined ? undefined : { version: 1, data: data as NonNullable<Opened["persistence"]>["data"] } }), false);
    assert.equal(cache.input("r"), undefined);
  }
  assert.equal(new SessionReopen({ ...input, config: { ...input.config, persist: false } }).confirm(opened), false);
  for (const patch of [{ capabilities: [] }, { parentSessionId: "other" }])
    assert.equal(new SessionReopen(input).confirm({ ...opened, ...patch }), false);
});

test("reopen uses committed values, clears removed thinking and keeps launch-only fields by value", () => {
  const original = structuredClone(input);
  const cache = new SessionReopen(original);
  Object.assign(original.config.env, { VAR: "changed" });
  assert.equal(cache.confirm(opened), true);
  assert.equal(cache.input("r"), undefined);
  cache.commit({ ...config, thinkingOption: "low" });
  assert.equal(cache.input("one")?.config.thinkingOption, "low");
  cache.commit(config);
  const restored = cache.input("two")!;
  const values = { fast: false, choice: "selected" };
  assert.deepEqual(restored, { ...input, requestId: "two", history: "skip", persistence: opened.persistence,
    config: { ...input.config, settings: values, providerOptions: values, model: "second", mode: "plan", thinkingOption: undefined } });
  Object.assign(restored.config.env, { VAR: "mutated" });
  assert.equal(cache.input("three")?.config.env.VAR, "original");
  cache.commit({ ...config, settings: undefined, providerOptions: values });
  assert.deepEqual(cache.input("four")?.config.settings, values);
});

test("wire mode metadata cannot grant or resurrect host authorization for automatic approvals", () => {
  const full = { ...config, mode: "full-access", modes: [
    { id: "full-access", label: "Native collision" },
    { id: "full-access", label: "Full access", isUnattended: true },
  ] };
  for (const mode of ["full-access", "auto", "accept-edits", "untrusted"]) {
    const cache = new SessionReopen(input);
    cache.confirm(opened);
    cache.commit({ ...full, mode });
    assert.equal(cache.input("blocked"), undefined);
    assert.equal(cache.matches(opened, { ...full, mode }), false);
    cache.confirmHostMode(mode);
    assert.equal(cache.input("allowed")?.config.mode, mode);
    cache.confirmHostMode(null);
    assert.equal(cache.input("reset"), undefined);
  }
  const cache = new SessionReopen({ ...input, config: { ...input.config, mode: "full-access" } });
  cache.confirm(opened);
  cache.commit(full);
  assert.equal(cache.input("explicit")?.config.mode, "full-access");
  cache.commit(config);
  cache.commit(full);
  assert.equal(cache.input("stale"), undefined);
  cache.commit({ ...config, settings: [{ type: "toggle", id: "auto_accept", label: "Legacy", value: true }] });
  assert.equal(cache.input("legacy"), undefined);
  cache.commit({ ...config, providerOptions: { auto_accept: true } });
  assert.equal(cache.input("legacy-options"), undefined);
});

test("ignore presentation ordering but reject persistence, capabilities or permission drift", () => {
  const cache = new SessionReopen(input);
  cache.confirm(opened);
  cache.commit(config);
  assert.ok(cache.matches({ ...opened, capabilities: [...opened.capabilities].reverse() }, config));
  assert.ok(!cache.matches({ ...opened, capabilities: ["session.persistence"] }, config));
  assert.ok(!cache.matches({ ...opened, persistence: { version: 1, data: { sessionId: "other" } } }, config));
  assert.ok(!cache.matches(opened));
  for (const patch of [{ mode: "full-access" }, { mode: undefined }, { settings: [] },
    { modes: [{ id: "plan", label: "Plan", isUnattended: true }] }]) assert.ok(!cache.matches(opened, { ...config, ...patch }));
});
