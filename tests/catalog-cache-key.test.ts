import test from "node:test";
import assert from "node:assert/strict";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { modeMetadataFingerprint } from "../server/vendor.ts";
import type { ProviderCatalogOptions, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { computeCatalogCacheKey, createCatalogCacheKey, getCatalogCacheKey } from "../server/catalog-cache-key.ts";
import { provider } from "../server/provider.ts";
import { DEFAULT_PROVIDER_ID } from "../server/provider-config.ts";

const CUSTOM_PROVIDER_ID = "better-paseo-antigravity-work";

const launch: ProviderLaunch = {
  command: "/opt/bin/agy",
  args: ["acp", "--disable-telemetry"],
  env: { HOME: "/home/fixture", PATH: `/usr/bin${delimiter}/bin` },
};
const key = (overrides: Partial<ProviderLaunch> = {}) =>
  getCatalogCacheKey({ scope: "global", launch: { ...launch, ...overrides } });

function workspaces(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "catalog-private-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return ["a", "b", "中文"].map(name => {
    const cwd = join(root, name);
    mkdirSync(cwd);
    return cwd;
  });
}

test("workspace checks precede hashing and fallback, follow directory links and redact failures", async t => {
  const [dir, parent] = workspaces(t);
  const file = join(parent, "private-file"), link = join(parent, "private-link");
  writeFileSync(file, "");
  symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
  assert.equal(await getCatalogCacheKey({ scope: "workspace", cwd: link, launch }), await key());
  rmSync(dir, { recursive: true });
  const wrapper = { ...launch, command: "/opt/private-wrapper" };
  for (const cwd of ["", ".", "private-relative", dir, link, file, file + "\0"]) {
    for (const chosen of [launch, wrapper, undefined]) {
      await assert.rejects(getCatalogCacheKey({ scope: "workspace", cwd, launch: chosen }), (error: Error) => {
        assert.equal(error.message, "Catalog workspace directory is unavailable.");
        assert.equal(error.cause, undefined);
        return true;
      });
    }
  }
  // Older hosts without a scope never opted into workspace validation.
  assert.equal(await getCatalogCacheKey({ cwd: dir, launch } as ProviderCatalogOptions), await key());
  assert.equal(await getCatalogCacheKey({ scope: "workspace", cwd: parent, launch: wrapper }), undefined);
});

test("provider exposes the shared catalog identity on its outer registration", async t => {
  const [a, b, chinese] = workspaces(t);
  assert.equal(provider().getCatalogCacheKey, getCatalogCacheKey);
  const expected = await key();
  assert.match(expected!, /^v1:[a-f0-9]{64}$/);
  const targets: ProviderCatalogOptions[] = [
    { scope: "global" },
    { scope: "global", force: true },
    { scope: "workspace", cwd: a },
    { scope: "workspace", cwd: b, force: false },
    { scope: "workspace", cwd: chinese, force: true },
  ];
  for (const target of targets)
    assert.equal(await provider().getCatalogCacheKey!({ ...target, launch }), expected);
});

test("mode metadata invalidates old catalogs while custom providers stay isolated", async () => {
  const input = {
    scope: "global" as const,
    launch: { ...launch, env: { Z: "fixture", HOME: "/home/fixture" } },
  };
  const legacy = "v1:f1402e57dd616fbbe824bc44542f055fc13656ed9a4c44b318a73759b8bacc0f";
  assert.match(modeMetadataFingerprint, /^[a-f0-9]{12}$/);
  const historical = "v1:" + createHash("sha256").update(JSON.stringify([
    `${DEFAULT_PROVIDER_ID}:catalog/v1`, modeMetadataFingerprint, launch.command, launch.args,
    [["HOME", "/home/fixture"], ["Z", "fixture"]],
  ])).digest("hex");
  assert.notEqual(historical, legacy);
  assert.equal(await getCatalogCacheKey(input), historical);
  assert.equal(await createCatalogCacheKey()(input), historical);
  assert.equal(await createCatalogCacheKey(DEFAULT_PROVIDER_ID)(input), historical);
  const custom = await createCatalogCacheKey(CUSTOM_PROVIDER_ID)(input);
  assert.match(custom!, /^v1:[a-f0-9]{64}$/);
  assert.notEqual(custom, historical);
  assert.equal(await provider({ id: CUSTOM_PROVIDER_ID }).getCatalogCacheKey!(input), custom);
  assert.equal(await provider().getCatalogCacheKey!(input), historical);
  assert.notEqual(await createCatalogCacheKey("another-provider")(input), custom);
  // Wrapper launches still fall back to host-owned per-target discovery for either ID.
  for (const id of [DEFAULT_PROVIDER_ID, CUSTOM_PROVIDER_ID]) {
    assert.equal(await createCatalogCacheKey(id)({
      ...input, launch: { ...input.launch, command: "/opt/bin/custom-wrapper" },
    }), undefined);
  }
});

test("environment order is irrelevant and inputs are not mutated", async () => {
  const env = { ...launch.env, Z: "1", a: "2", B: "3", z: "4", "é": "5" };
  const reversed = Object.fromEntries(Object.entries(env).reverse());
  const args = [...launch.args];
  const input = { scope: "global" as const, launch: { ...launch, args, env } };
  const before = structuredClone(input);
  Object.freeze(args);
  Object.freeze(env);
  Object.freeze(input.launch);
  Object.freeze(input);
  assert.equal(await getCatalogCacheKey(input), await key({ env: reversed }));
  assert.deepEqual(input, before);
});

test("all launch dimensions, arbitrary env and argv order separate catalogs", async () => {
  const expected = await key();
  const changed: Partial<ProviderLaunch>[] = [
    { command: "/another/bin/agy" },
    { args: ["acp"] },
    { args: ["acp", "--disable-telemetry", "--sandbox"] },
    { env: { ...launch.env, HOME: "/another/home" } },
    { env: { ...launch.env, PATH: "/other/bin" } },
    { env: { PATH: launch.env.PATH } },
    { env: { ...launch.env, SSH_CONNECTION: "fixture ssh" } },
    { env: { ...launch.env, GEMINI_API_KEY: "fixture-not-a-real-key" } },
    { env: { ...launch.env, HTTPS_PROXY: "http://fixture:password@proxy.invalid" } },
    { env: { ...launch.env, FUTURE_AUTH_SETTING: "different" } },
    { env: { ...launch.env, EMPTY: "" } },
  ];
  for (const change of changed) {
    const actual = await key(change);
    assert.match(actual!, /^v1:[a-f0-9]{64}$/);
    assert.notEqual(actual, expected);
  }
  assert.notEqual(
    await key({ args: ["acp", "--sandbox", "--stdio"] }),
    await key({ args: ["acp", "--stdio", "--sandbox"] }),
  );
  assert.notEqual(
    await key({ env: { ...launch.env, FUTURE_AUTH_SETTING: "one" } }),
    await key({ env: { ...launch.env, FUTURE_AUTH_SETTING: "two" } }),
  );
});

test("opaque identity contains no raw credentials, paths, variable names or arguments", async () => {
  const env = { ...launch.env, GEMINI_API_KEY: "fixture-secret-value", HTTPS_PROXY: "http://user:pass@proxy.invalid" };
  const actual = (await key({ env }))!;
  assert.match(actual, /^v1:[a-f0-9]{64}$/);
  for (const text of [launch.command, ...launch.args, ...Object.keys(env), ...Object.values(env)])
    assert.ok(!actual.includes(text));
});

test("missing, relative and nonstandard executables do not share discovery", async () => {
  assert.equal(await getCatalogCacheKey({ scope: "global" }), undefined);
  for (const command of ["", " ", "agy", "./agy", "bin/agy", "/usr/bin/node", "/usr/bin/env", "/bin/sh", "/opt/bin/agy-wrapper"])
    assert.equal(await key({ command }), undefined, command);
});

test("only known bare boolean ACP switches share; all custom argv conservatively fall back", async () => {
  for (const arg of ["--disable-telemetry", "--disable_telemetry", "--stdio", "--sandbox", "--dangerously-skip-permissions"])
    assert.match((await key({ args: ["acp", arg] }))!, /^v1:[a-f0-9]{64}$/);
  const custom = [
    [], ["--version"], ["./wrapper.mjs", "acp"], ["/abs/wrapper.mjs", "acp"],
    ["-e", "inline code", "acp"], ["acp", "--"], ["acp", "other"],
    ["acp", "."], ["acp", "../settings"], ["acp", "--unknown"],
    ["acp", "--stdio=true"], ["acp", "--sandbox", "false"],
    ["acp", "--agent", "local-agent"], ["acp", "--agent=local-agent"],
    ["acp", "--add-dir", "/abs/extra"], ["acp", "--settings", '{"model":"fixture"}'],
  ];
  for (const flag of ["--app-data-dir", "--app_data_dir", "--gemini-dir", "--gemini_dir", "--cli_dir_name", "--log-file", "--cli_log_file", "--settings"]) {
    for (const value of ["./relative", "/absolute/path"]) {
      custom.push(["acp", flag, value], ["acp", `${flag}=${value}`]);
    }
    custom.push(["acp", flag]);
  }
  for (const args of custom)
    assert.equal(await key({ args }), undefined, JSON.stringify(args));
});

for (const name of [
  "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "GEMINI_HOME", "GEMINI_CLI_HOME", "ANTIGRAVITY_HOME", "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
]) {
  test(`relative ${name} retains target-scoped discovery`, async () => {
    for (const value of [".", "..", "./local", "local/file", "~/config", " "])
      assert.equal(await key({ env: { ...launch.env, [name]: value } }), undefined);
    for (const value of ["/absolute/path", ""])
      assert.match((await key({ env: { ...launch.env, [name]: value } }))!, /^v1:[a-f0-9]{64}$/);
  });
}

for (const name of ["PATH", "SSL_CERT_DIR", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS"]) {
  test(`${name} checks every path-list entry, including empty entries`, async () => {
    // Entries are split on the platform delimiter, as the code under test does.
    const d = delimiter;
    for (const value of ["", ".", "relative", `/absolute${d}relative`, `/absolute${d}`, `${d}/absolute`, `/absolute${d}${d}/other`])
      assert.equal(await key({ env: { ...launch.env, [name]: value } }), undefined);
    assert.match((await key({ env: { ...launch.env, [name]: `/absolute${d}/other` } }))!, /^v1:[a-f0-9]{64}$/);
    const env = { ...launch.env };
    delete env[name];
    assert.match((await key({ env }))!, /^v1:[a-f0-9]{64}$/);
  });
}

test("Windows agy.exe launches share catalog identity and validate env case-insensitively", () => {
  const winLaunch: ProviderLaunch = {
    command: "C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe",
    args: ["acp", "--disable-telemetry"],
    env: {
      USERPROFILE: "C:\\Users\\fixture",
      APPDATA: "C:\\Users\\fixture\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local",
      ANTIGRAVITY_APP_DATA_DIR: "C:/Users/fixture/.gemini/antigravity-cli",
      Path: "C:\\Windows\\System32;C:\\Users\\fixture\\AppData\\Local\\agy\\bin",
    },
  };
  const winKey = (overrides: Partial<ProviderLaunch> = {}) =>
    computeCatalogCacheKey({ ...winLaunch, ...overrides }, "win32");

  const expected = winKey();
  assert.match(expected!, /^v1:[a-f0-9]{64}$/);
  assert.match(winKey({ command: "C:\\Tools\\AGY.EXE" })!, /^v1:[a-f0-9]{64}$/);
  assert.match(winKey({ command: "\\\\server\\share\\agy.exe" })!, /^v1:[a-f0-9]{64}$/);
  assert.equal(computeCatalogCacheKey(winLaunch, "linux"), undefined);

  for (const command of [
    "agy.exe",
    ".\\agy.exe",
    "C:agy.exe",
    "C:\\Tools\\agy.cmd",
    "C:\\Tools\\agy.bat",
    "C:\\Tools\\agy-wrapper.exe",
  ])
    assert.equal(winKey({ command }), undefined, command);

  for (const badEnv of [
    { ...winLaunch.env, Path: "C:\\Windows\\System32;relative" },
    { ...winLaunch.env, Path: "C:\\Windows\\System32;" },
    { ...winLaunch.env, Path: "C:\\Windows\\System32;;C:\\Tools" },
    { ...winLaunch.env, path: "C:relative" },
    { ...winLaunch.env, AppData: "relative\\appdata" },
    { ...winLaunch.env, LocalAppData: ".\\local" },
    { ...winLaunch.env, UserProfile: "C:Users\\fixture" },
    { ...winLaunch.env, antigravity_app_data_dir: "./data" },
  ])
    assert.equal(winKey({ env: badEnv }), undefined, JSON.stringify(badEnv));
});
