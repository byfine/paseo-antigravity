import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const script = new URL("../scripts/check-release.mjs", import.meta.url);
const { checkRelease, evaluateRelease } = await import(script.href);
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tag = `v${version}`;
const wrongTag = tag === "v1.0.0" ? "v2.0.0" : "v1.0.0";

// Negative cases use an in-memory release, never edits to the checkout.
function fixture() {
  const pkg = { name: "example", license: "Apache-2.0", version: "1.2.3", packageManager: "pnpm@10.33.2" };
  const sdk = {
    packageManager: pkg.packageManager,
    devDependencies: { "@getpaseo/plugin": "0.22.0", "@getpaseo/client": "0.22.0", "@getpaseo/protocol": "0.22.0" },
  };
  const files: Record<string, string> = {
    "paseo-plugin.json": JSON.stringify({ id: pkg.name }),
    "VALIDATION.md": "# Validation\r\n\r\n## 1.2.3 release: sample\r\n",
    "index.server.ts": "export {};", "index.client.tsx": "export {};",
    LICENSE: "license", "LICENSE-Paseo": "upstream", "README.md": "readme", "AGENTS.md": "charter",
    "OVERVIEW.md": "overview", "OVERVIEW.zh-CN.md": "介绍",
    "pnpm-lock.yaml": "lock", "tests/sdk-current/pnpm-lock.yaml": "lock",
  };
  const errors = (): string[] => evaluateRelease({
    ...files, "package.json": JSON.stringify(pkg), "tests/sdk-current/package.json": JSON.stringify(sdk),
  }).errors;
  return { pkg, sdk, files, errors };
}

test("the checkout passes with or without its current release tag", () => {
  assert.deepEqual(checkRelease(root).errors, []);
  assert.deepEqual(checkRelease(root, { tag }).errors, []);
  assert.deepEqual(fixture().errors(), []);
});

test("release tags require the v prefix, a stable version and an exact match", () => {
  for (const invalid of ["", version, `${tag}-rc.1`, "v1.2", "v1.2.3+build"]) {
    assert.match(checkRelease(root, { tag: invalid }).errors.join("\n"), /--tag must have the form/);
  }
  assert.match(checkRelease(root, { tag: wrongTag }).errors.join("\n"), /does not match package.json/);
});

test("only a stable package version and the first validation section count", () => {
  const { pkg, files, errors } = fixture();
  for (const invalid of ["# No release heading", "## 1.2.30 release: wrong\n## 1.2.3 release: older\n"]) {
    files["VALIDATION.md"] = invalid;
    assert.match(errors().join("\n"), /VALIDATION.md: first ## heading/);
  }
  pkg.version = "1.2.3-rc.1";
  files["VALIDATION.md"] = "## 1.2.3-rc.1 release: candidate";
  assert.deepEqual(errors(), ["package.json: expected a stable X.Y.Z version"]);
});

test("SDK packages must be exact pins at one version and use the root package manager", () => {
  const { sdk, errors } = fixture();
  sdk.devDependencies["@getpaseo/client"] = "0.22.1";
  assert.deepEqual(errors(), ["tests/sdk-current/package.json: Paseo SDK versions must match"]);
  sdk.devDependencies["@getpaseo/plugin"] = "^0.22.0";
  sdk.devDependencies["@getpaseo/protocol"] = "~0.22.0";
  sdk.packageManager = "pnpm@9.0.0";
  const report = errors().join("\n");
  assert.match(report, /@getpaseo\/plugin must be pinned/);
  assert.match(report, /@getpaseo\/protocol must be pinned/);
  assert.match(report, /packageManager must match/);
});

test("release check lists independent metadata and file errors together", () => {
  const { pkg, files, errors } = fixture();
  pkg.license = "MIT";
  pkg.name = "other";
  pkg.packageManager = " ";
  delete files["LICENSE-Paseo"];
  files["tests/sdk-current/pnpm-lock.yaml"] = "\n";
  const report = errors().join("\n");
  assert.match(report, /license must be Apache-2.0/);
  assert.match(report, /name must match paseo-plugin.json id/);
  assert.match(report, /packageManager is required/);
  assert.match(report, /LICENSE-Paseo: missing/);
  assert.match(report, /tests\/sdk-current\/pnpm-lock.yaml: .*empty/);
  files["paseo-plugin.json"] = "{";
  assert.match(errors().join("\n"), /paseo-plugin.json: expected a JSON object/);
});

test("release CLI uses the script's repository and rejects unknown, incomplete or extra arguments", () => {
  const run = (...args: string[]) => {
    const child = spawnSync(process.execPath, [join(root, "scripts/check-release.mjs"), ...args], {
      cwd: import.meta.dirname, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(child.error);
    return child;
  };
  const ok = run("--tag", tag);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes(tag));
  const mismatch = run("--tag", wrongTag);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match package.json/);
  for (const args of [["--unknown"], ["--tag"], ["--tag", tag, "extra"]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  }
});
