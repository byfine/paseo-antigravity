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

test("both listings describe opt-in ACP crash recovery and the saved-session boundary", () => {
  assert.match(manifest.description, /ACP crash auto-recovery for saved sessions.*off by default/);
  assert.match(manifest.translations["zh-CN"].description, /持久化会话的 ACP 进程崩溃自动重连.*默认关闭/);
  for (const file of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
    const text = readFileSync(join(root, file), "utf8");
    for (const id of ["usage-quota", "stall-recovery", "crash-recovery", "local-activity", "mcp-lazy-proxy"]) {
      assert.ok(text.includes("`" + id + "`"), file + ": missing " + id);
    }
    assert.match(text, /crash-recovery`.*1–5.*2/);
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

for (const file of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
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
