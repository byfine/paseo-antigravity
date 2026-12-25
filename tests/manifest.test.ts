import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { DEFAULT_PROVIDER_ID } from "../shared/provider-id";

const root = realpathSync(join(import.meta.dirname, ".."));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const manifest = JSON.parse(
  readFileSync(join(root, "paseo-plugin.json"), "utf8"),
);

test("manifest, package and default provider share one identity", () => {
  assert.equal(manifest.id, pkg.name);
  assert.equal(pkg.name, DEFAULT_PROVIDER_ID);
});

test("English and Simplified Chinese listings have names and descriptions", () => {
  for (const [locale, listing] of [["en", manifest], ["zh-CN", manifest.translations["zh-CN"]]]) {
    for (const key of ["name", "description"]) {
      assert.ok(typeof listing?.[key] === "string" && listing[key].trim(), `${locale}: missing ${key}`);
    }
  }
});

test("Paseo compatibility keeps the minimum without an upper bound", () => {
  // Do not exclude newer daemons (such as 0.18.0) without a known API break.
  // Keep 0.17.3 itself supported, not just versions strictly above it.
  assert.equal(manifest.requirements.paseo, ">=0.17.3");
});

test("manifest icon and listing media assets exist inside the plugin directory", () => {
  assert.equal(manifest.icon, "icon.png");
  assert.deepEqual(manifest.media, [
    "assets/settings-screen.png",
    "assets/plan-quota-usage.png",
    "assets/sse-stall-recovery.png",
  ]);
  const seen = new Set<string>();
  for (const asset of [manifest.icon, ...manifest.media]) {
    assert.ok(typeof asset === "string" && asset.length > 0 &&
      !asset.startsWith("/") && !asset.includes("..") && !/[\\:]/.test(asset), `unsafe asset path: ${asset}`);
    const path = realpathSync(join(root, asset));
    const rel = relative(root, path);
    assert.ok(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`), `asset escapes plugin: ${asset}`);
    assert.ok(statSync(path).isFile(), `not a regular file: ${asset}`);
    assert.ok(!seen.has(path), `duplicate asset: ${asset}`);
    seen.add(path);
  }
});

const installCommand = /\b(?:paseo\s+plugin\s+(?:add|install)|npm\s+(?:install|i)|pnpm\s+(?:add|install))\b/i;

const retiredRecovery = /crash[-_ ]?(?:auto[-_ ]?)?recovery|auto[- ]?reconnect|崩溃(?:自动)?恢复|自动重连/i;

test("registry metadata omits installation commands and retired recovery claims", () => {
  const metadata = JSON.stringify(manifest);
  assert.doesNotMatch(metadata, installCommand);
  assert.doesNotMatch(metadata, retiredRecovery);
});

for (const { file, listing, on, off, quota, optional } of [
  {
    file: "OVERVIEW.md", listing: manifest, on: "on by default", off: "off by default",
    quota: /Plan quota.*on by default/,
    optional: /SSE stall recovery.*Paseo MCP lazy proxy.*read-only local activity.*Swarm Board.*off by default/,
  },
  {
    file: "OVERVIEW.zh-CN.md", listing: manifest.translations["zh-CN"], on: "默认开启", off: "默认关闭",
    quota: /套餐用量.*默认开启/,
    optional: /SSE 静默恢复.*Paseo MCP 延迟代理.*只读本地活动.*Swarm 看板.*默认关闭/,
  },
]) {
  test(`${file} matches its registry summary and lists exactly four host settings with their defaults`, () => {
    const markdown = readFileSync(join(root, file), "utf8");
    const [title, summary] = markdown.split(/\r?\n\r?\n/);
    assert.equal(title, "# " + listing.name);
    assert.equal(summary, listing.description);
    assert.match(summary, quota);
    assert.match(summary, optional);
    assert.doesNotMatch(markdown, retiredRecovery);

    const rows = [...markdown.matchAll(/^  - `([\w-]+)` *(?:\(|（)([^)）]+)[)）]/gm)];
    assert.equal(rows.length, 4);
    assert.deepEqual(Object.fromEntries(rows.map(([, id, state]) => [id, state])), {
      "usage-quota": on,
      "stall-recovery": off,
      "local-activity": off,
      "mcp-lazy-proxy": off,
    });
  });

  test(`${file} is nonempty, omits installation commands and contains valid JSON examples`, () => {
    const markdown = readFileSync(join(root, file), "utf8");
    assert.ok(markdown.trim(), `${file} is empty`);
    assert.doesNotMatch(markdown, installCommand);
    const blocks = /^[ \t]*(`{3,}|~{3,})[ \t]*json\b[^\r\n]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gim;
    for (const match of markdown.matchAll(blocks)) {
      assert.doesNotThrow(() => JSON.parse(match[2]), `invalid JSON in ${file} at offset ${match.index}`);
    }
  });
}
