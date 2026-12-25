import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import type {
  PluginServerContext,
  PluginSettings,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import type { SettingsDefinition } from "@getpaseo/plugin";
import contribute from "../index.server.ts";
import {
  LOCAL_ACTIVITY_DEFAULTS,
  MCP_LAZY_PROXY_DEFAULTS,
  STALL_RECOVERY_DEFAULTS,
  USAGE_QUOTA_DEFAULTS,
  type localActivitySettingsSchema,
  type usageQuotaSettingsSchema,
} from "../shared/settings.ts";
import { swarmWatch, type SwarmWatchEvent } from "../shared/swarm.ts";
import type { createSwarmWatchHandler } from "../server/swarm-subscription.ts";

function temporaryHome(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "antigravity-home-"));
  const previous = process.env.PASEO_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.PASEO_HOME = home;
  return home;
}

test("startup only registers, subscribes to and reads the four current host settings", async (t) => {
  temporaryHome(t);
  const current = {
    "stall-recovery": STALL_RECOVERY_DEFAULTS,
    "usage-quota": USAGE_QUOTA_DEFAULTS,
    "mcp-lazy-proxy": MCP_LAZY_PROXY_DEFAULTS,
    "local-activity": LOCAL_ACTIVITY_DEFAULTS,
  };
  for (const legacy of [
    { version: 1, values: { enabled: true, maxReconnects: 2 } },
    { version: 1, values: { enabled: "invalid" } },
    { version: 2, values: { enabled: true } },
  ]) {
    const documents = new Map<string, { version: number; values: unknown }>([
      ["crash-recovery", legacy],
    ]);
    for (const [id, values] of Object.entries(current)) documents.set(id, { version: 1, values });
    const registered: string[] = [];
    const subscribed: string[] = [];
    const reads: string[] = [];
    const cleanup = contribute({
      registerSettings({ id, version, schema }: SettingsDefinition) {
        registered.push(id);
        return {
          subscribe() {
            subscribed.push(id);
            return () => {};
          },
          async read() {
            reads.push(id);
            const doc = documents.get(id)!;
            const parsed = schema.safeParse(doc.values);
            return doc.version === version && parsed.success
              ? { status: "ready", revision: id, values: parsed.data }
              : { status: "invalid", revision: id, error: "Invalid settings" };
          },
        };
      },
      registerProvider() {},
      registerUsageSource() {},
    } as unknown as PluginServerContext);
    await setImmediate();
    cleanup();
    for (const ids of [registered, subscribed, reads]) {
      assert.deepEqual(ids.sort(), Object.keys(current).sort());
    }
  }
});

test("provider and usage source labels follow the configuration on reload", (t) => {
  const home = temporaryHome(t);
  const main = "better-paseo-antigravity";
  const custom = main + "-work";
  for (const [mainLabel, customLabel, expected] of [
    [" Personal ", " Work team ", ["Personal", "Work team"]],
    ["  ", "", ["Better Paseo Antigravity", "Better Paseo Antigravity (work)"]],
  ] as const) {
    const providers = { [main]: { label: mainLabel }, [custom]: { label: customLabel } };
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { providers } }));
    const providerLabels: string[] = [];
    const usageLabels: string[] = [];
    const cleanup = contribute({
      registerSettings() {
        return { subscribe: () => () => {}, read: async () => ({ status: "invalid" }) };
      },
      registerProvider({ label }: ProviderRegistration) { providerLabels.push(label); },
      registerUsageSource({ label }: UsageSourceRegistration) { usageLabels.push(label); },
    } as unknown as PluginServerContext);
    cleanup();
    assert.deepEqual(providerLabels, expected);
    assert.deepEqual(usageLabels, expected);
  }
});

test("registers configured providers with shared settings and owner-scoped usage", async (t) => {
  const home = temporaryHome(t);
  const names = ["alpha", "build-bot", "demo-1", "lab", "qa", "research", "work-42"];
  const ids = names.map(name => "better-paseo-antigravity-" + name);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { providers: Object.fromEntries(ids.map(id => [id, {}])) },
  }));
  const providers: ProviderRegistration[] = [];
  const usageSources: UsageSourceRegistration[] = [];
  const registeredSettings: SettingsDefinition[] = [];
  const handledContracts: unknown[] = [];
  let watch!: ReturnType<typeof createSwarmWatchHandler>;
  let emitActivityState!: (state: PluginSettingsState<typeof localActivitySettingsSchema>) => void;
  let unsubscribed = 0;
  let emitUsageState:
    | ((state: PluginSettingsState<typeof usageQuotaSettingsSchema>) => void)
    | undefined;

  const server = new Proxy(
    {
      registerSettings(definition: SettingsDefinition) {
        registeredSettings.push(definition);
        const defaults =
          definition.id === "usage-quota"
            ? { ...USAGE_QUOTA_DEFAULTS }
            : definition.id === "mcp-lazy-proxy"
              ? { ...MCP_LAZY_PROXY_DEFAULTS }
              : definition.id === "local-activity"
                ? { ...LOCAL_ACTIVITY_DEFAULTS }
                : { ...STALL_RECOVERY_DEFAULTS };
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev-1",
            values: defaults,
          }),
          subscribe: (listener: (state: unknown) => void) => {
            if (definition.id === "usage-quota") {
              emitUsageState = listener as typeof emitUsageState;
            } else if (definition.id === "local-activity") {
              emitActivityState = listener;
            }
            return () => {
              unsubscribed++;
            };
          },
        } as unknown as PluginSettings<typeof definition.schema>;
      },
      registerProvider(registration: ProviderRegistration) {
        providers.push(registration);
      },
      registerUsageSource(registration: UsageSourceRegistration) {
        usageSources.push(registration);
      },
      handle(contract: unknown, handler: unknown) {
        assert.equal(typeof handler, "function");
        handledContracts.push(contract);
        if (contract === swarmWatch) watch = handler as typeof watch;
      },
    },
    {
      get(target, key) {
        assert.ok(
          key === "registerProvider" ||
            key === "registerSettings" ||
            key === "registerUsageSource" ||
            key === "handle",
          `unexpected plugin contribution: ${String(key)}`,
        );
        return Reflect.get(target, key);
      },
    },
  ) as unknown as PluginServerContext;

  const cleanup = contribute(server);
  assert.deepEqual(
    registeredSettings.map((s) => ({ id: s.id, scope: s.scope, version: s.version })),
    [
      { id: "stall-recovery", scope: "host", version: 1 },
      { id: "usage-quota", scope: "host", version: 1 },
      { id: "mcp-lazy-proxy", scope: "host", version: 1 },
      { id: "local-activity", scope: "host", version: 1 },
    ],
  );
  assert.deepEqual(handledContracts, [swarmWatch]);

  await t.test("registered Swarm watch responds to local activity changes until aborted", async (t) => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const events: SwarmWatchEvent[] = [];
    const refreshed: string[] = [];
    const done = watch({ agentId: "agent-1" }, {
      signal: controller.signal,
      push: async event => { events.push(event); },
      paseo: {
        agents: {
          ref: (id: string) => ({
            refresh: async () => {
              refreshed.push(id);
              return { provider: "other" };
            },
          }),
        },
      } as unknown as Parameters<typeof watch>[1]["paseo"],
    });
    await setImmediate();
    assert.deepEqual(events, [{ status: "disabled" }]);
    assert.deepEqual(refreshed, []);

    // A setting notification wakes both the disabled wait and the long foreign-provider poll.
    emitActivityState({ status: "ready", revision: "on", values: { enabled: true } });
    await setImmediate();
    assert.deepEqual(refreshed, ["agent-1"]);
    assert.deepEqual(events.at(-1), { status: "inactive" });
    emitActivityState({ status: "ready", revision: "off", values: { enabled: false } });
    await setImmediate();
    assert.deepEqual(events, [{ status: "disabled" }, { status: "inactive" }, { status: "disabled" }]);

    controller.abort();
    await done;
    emitActivityState({ status: "ready", revision: "on-again", values: { enabled: true } });
    await setImmediate();
    assert.equal(events.length, 3);
    assert.deepEqual(refreshed, ["agent-1"]);
  });

  assert.equal(providers.length, 1 + ids.length);
  const registration = providers[0]!;
  assert.equal(registration.id, "better-paseo-antigravity");
  assert.equal(registration.label, "Better Paseo Antigravity");
  assert.deepEqual(registration.command, ["agy", "acp", "--disable-telemetry"]);
  assert.equal((registration as { catalogRefresh?: string }).catalogRefresh, "on_demand");
  assert.equal(typeof registration.connect, "function");
  assert.equal(typeof registration.status, "function");
  assert.equal(typeof registration.getCatalogCacheKey, "function");
  assert.equal("requiresConfiguration" in registration, false);
  for (const [index, expectedId] of ids.entries()) {
    const custom = providers[index + 1]!;
    assert.equal(custom.id, expectedId);
    assert.equal(custom.label, `Better Paseo Antigravity (${names[index]})`);
    assert.equal(custom.requiresConfiguration, true);
    assert.deepEqual(custom.command, registration.command);
    assert.equal((custom as { catalogRefresh?: string }).catalogRefresh, "on_demand");
    assert.equal(typeof custom.connect, "function");
    assert.equal(typeof custom.status, "function");
    assert.equal(typeof custom.getCatalogCacheKey, "function");
  }

  assert.equal(usageSources.length, providers.length);
  const usageSource = usageSources[0]!;
  const fixture = fileURLToPath(new URL("./fixture.mjs", import.meta.url));
  const launch = { command: process.execPath, args: [fixture, "acp"], env: {} };
  const initialAccounts = await usageSource.discover({ kind: "global", launch });
  assert.equal(initialAccounts.length, 1);
  for (const [index, source] of usageSources.entries()) {
    const { id, label } = providers[index]!;
    assert.equal(source.id, id);
    assert.equal(source.label, label);
    assert.equal(source.provider, id);
    assert.deepEqual(source.providers, [id]);
    assert.deepEqual(await source.discover({ kind: "global", launch }), index ? [] : initialAccounts);
    assert.deepEqual(await source.discover({ kind: "session", provider: "other", env: {}, launch }), []);
  }

  // Reproduce Paseo's publishUsageSources boundary, not direct discovery with
  // a launch handed to every source. Exactly one source must own each session.
  for (const { id } of providers) {
    const reports = await Promise.all(usageSources.map(async source => {
      const accounts = await source.discover({
        kind: "session", provider: id, env: {},
        ...(source.provider === id ? { launch } : {}),
      });
      return accounts.map(account => ({ source, account }));
    }));
    const matches = reports.flat();
    assert.equal(matches.length, 1);
    const { source, account } = matches[0]!;
    assert.equal(source.id, id);
    assert.equal((await source.fetch(account.input)).status, "available");
  }
  const other = usageSources[1]!;
  const [custom] = await other.discover({
    kind: "session", provider: other.provider!, env: { ANTIGRAVITY_HOME: home }, launch,
  });
  await assert.rejects(usageSource.fetch(custom!.input), /launch no longer exists/);
  emitUsageState!({ status: "ready", revision: "rev-2", values: { enabled: false } });
  assert.deepEqual(await usageSource.discover({ kind: "global", launch }), []);
  for (const source of usageSources) {
    assert.equal((await source.fetch(initialAccounts[0]!.input)).status, "unavailable");
    assert.deepEqual(
      await source.discover({ kind: "session", provider: source.provider!, env: {}, launch }),
      [],
    );
  }
  // Re-enabling advances input generation so host caches do not reuse disabled-state entries.
  emitUsageState!({ status: "ready", revision: "rev-3", values: { enabled: true } });
  const reenabledAccounts = await usageSource.discover({ kind: "global", launch });
  assert.equal(reenabledAccounts.length, 1);
  assert.notDeepEqual(reenabledAccounts[0]!.input, initialAccounts[0]!.input);

  assert.equal(typeof cleanup, "function");
  assert.equal(unsubscribed, 0);
  await cleanup();
  assert.equal(unsubscribed, 4);
  // Disposed usage source never discovers or fetches.
  assert.deepEqual(await usageSource.discover({ kind: "global", launch }), []);
  for (const source of usageSources) {
    assert.deepEqual(await source.discover({ kind: "session", provider: source.provider!, env: {}, launch }), []);
  }
});
