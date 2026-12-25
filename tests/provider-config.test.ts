import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredProviders } from "../server/provider-config.ts";

const main = "better-paseo-antigravity";
const prefix = main + "-";
const mainOnly = [[main, undefined]];

test("reads only owned provider IDs and labels, re-evaluating on each contribution", t => {
  const home = mkdtempSync(join(tmpdir(), "antigravity-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, "config.json");
  assert.deepEqual([...configuredProviders(home)], mainOnly);
  const providers = {
    [main]: { label: "  Personal " },
    "antigravity-other": {},
    [prefix]: {},
    [prefix + "no spaces"]: {},
    [prefix + "UPPER"]: {},
    [prefix + "build.bot"]: {},
    [prefix + "demo_1"]: {},
    [prefix + "foreign"]: { extends: "acp", label: "Foreign" },
    [prefix + "off"]: { enabled: false, label: "Off" },
    [prefix + "bad"]: [],
    [prefix + "null"]: null,
    [prefix + "work"]: { label: " Work team\t", env: { PRIVATE_SENTINEL: "never returned" } },
    [prefix + "42"]: {},
  };
  writeFileSync(config, "\uFEFF" + JSON.stringify({ agents: { providers } }));
  assert.deepEqual([...configuredProviders(home)], [
    [main, "Personal"],
    [prefix + "42", undefined],
    [prefix + "work", "Work team"],
  ]);
  writeFileSync(config, JSON.stringify({ agents: { providers: { [prefix + "new"]: {} } } }));
  assert.deepEqual([...configuredProviders(home)], [...mainOnly, [prefix + "new", undefined]]);
  for (const raw of ["null", "{}", '{"agents":{"providers":[]}}']) {
    writeFileSync(config, raw);
    assert.deepEqual([...configuredProviders(home)], mainOnly);
  }
  const warn = t.mock.method(console, "warn", () => {});
  writeFileSync(config, "PRIVATE_SENTINEL invalid config");
  assert.deepEqual([...configuredProviders(home)], mainOnly);
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0]!.arguments), /PRIVATE_SENTINEL/);
});

test("invalid labels fall back; disabled, inherited and malformed entries cannot override labels", t => {
  const home = mkdtempSync(join(tmpdir(), "antigravity-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const custom = prefix + "work";
  function readEntries(entry: unknown) {
    const providers = { [main]: entry, [custom]: entry };
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { providers } }));
    return [...configuredProviders(home)];
  }

  for (const label of [undefined, "", " \t ", 42, false, null, ["name"]]) {
    assert.deepEqual(readEntries({ label }), [...mainOnly, [custom, undefined]]);
  }
  for (const entry of [
    { enabled: false, label: "Off" },
    { extends: "acp", label: "Inherited" },
    { extends: null, label: "Inherited" },
    null,
    [],
  ]) {
    assert.deepEqual(readEntries(entry), mainOnly);
  }
});
