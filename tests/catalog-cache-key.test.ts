import test from "node:test";
import assert from "node:assert/strict";
import { delimiter, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { modeMetadataFingerprint } from "../server/vendor.ts";
import type { ProviderCatalogOptions, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { createCatalogCacheKey, getCatalogCacheKey } from "../server/catalog-cache-key.ts";
import { provider } from "../server/provider.ts";
import { DEFAULT_PROVIDER_ID } from "../server/provider-config.ts";

const CUSTOM_PROVIDER_ID = "better-paseo-antigravity-work";

const launch: ProviderLaunch = {
  command: resolve("/opt/bin/agy"),
  args: ["acp", "--disable-telemetry"],
  env: { HOME: resolve("/home/fixture"), PATH: [resolve("/usr/bin"), resolve("/bin")].join(delimiter) },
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
    launch: { ...launch, env: { Z: "fixture", HOME: launch.env.HOME } },
  };
  const legacy = "v1:f1402e57dd616fbbe824bc44542f055fc13656ed9a4c44b318a73759b8bacc0f";
  assert.match(modeMetadataFingerprint, /^[a-f0-9]{12}$/);
  const historical = "v1:" + createHash("sha256").update(JSON.stringify([
    `${DEFAULT_PROVIDER_ID}:catalog/v1`, modeMetadataFingerprint, launch.command, launch.args,
    [["HOME", launch.env.HOME], ["Z", "fixture"]],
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
    { command: resolve("/another/bin/agy") },
    { args: ["acp"] },
    { args: ["acp", "--disable-telemetry", "--sandbox"] },
    { env: { ...launch.env, HOME: resolve("/another/home") } },
    { env: { ...launch.env, PATH: resolve("/other/bin") } },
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

test("Windows shares official CLI names, never batch shims; POSIX requires exact agy", async () => {
  const windows = createCatalogCacheKey(undefined, "win32");
  const posix = createCatalogCacheKey(undefined, "linux");
  for (const name of ["agy", "AGY", "agy.exe", "AGY.EXE", "agy.cmd", "AGY.BAT"]) {
    const target = (command: string) => ({ scope: "global" as const, launch: { ...launch, command, env: {} } });
    const result = await windows(target(`C:\\bin\\${name}`));
    if (["agy.cmd", "AGY.BAT"].includes(name)) assert.equal(result, undefined);
    else assert.match(result!, /^v1:[a-f0-9]{64}$/);
    assert.equal(!!await posix(target(`/bin/${name}`)), name === "agy");
  }
});

test("Windows catalog paths require a drive root or UNC share, including mixed-case env keys", async () => {
  const windows = createCatalogCacheKey(undefined, "win32");
  const digest = (env: Record<string, string>, command = "C:\\bin\\agy.exe") =>
    windows({ scope: "global", launch: { ...launch, command, env } });
  for (const path of ["\\profiles\\p", "/profiles/p", "C:profiles\\p", "relative", "\\\\server"]) {
    for (const name of ["Home", "antigravity_home", "UserProfile"])
      assert.equal(await digest({ [name]: path }), undefined, name);
    assert.equal(await digest({ Path: "D:\\bin;" + path }), undefined);
    assert.equal(await digest({ PATH: "D:\\bin", Path: path }), undefined);
  }
  for (const command of ["\\bin\\agy.exe", "/bin/agy", "D:bin\\agy"])
    assert.equal(await digest({}, command), undefined);
  for (const command of ["C:/bin/agy", "\\\\server\\share\\agy.exe"])
    assert.match((await digest({ Path: "C:\\bin;D:/bin", Home: "\\\\server\\share", antigravity_home: "E:\\data" }, command))!,
      /^v1:[a-f0-9]{64}$/);
  const posix = createCatalogCacheKey(undefined, "linux");
  assert.ok(await posix({ scope: "global", launch: { command: "/bin/agy", args: ["acp"], env: { Home: "relative" } } }));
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
    for (const value of [resolve("/absolute/path"), ""])
      assert.match((await key({ env: { ...launch.env, [name]: value } }))!, /^v1:[a-f0-9]{64}$/);
  });
}

for (const name of ["PATH", "SSL_CERT_DIR", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS"]) {
  test(`${name} checks every path-list entry, including empty entries`, async () => {
    // Entries are split on the platform delimiter, as the code under test does.
    const d = delimiter, a = resolve("/absolute"), b = resolve("/other");
    for (const value of ["", ".", "relative", `${a}${d}relative`, `${a}${d}`, `${d}${a}`, `${a}${d}${d}${b}`])
      assert.equal(await key({ env: { ...launch.env, [name]: value } }), undefined);
    assert.match((await key({ env: { ...launch.env, [name]: `${a}${d}${b}` } }))!, /^v1:[a-f0-9]{64}$/);
    const env = { ...launch.env };
    delete env[name];
    assert.match((await key({ env }))!, /^v1:[a-f0-9]{64}$/);
  });
}

test("Windows validates APPDATA, LOCALAPPDATA and ANTIGRAVITY_APP_DATA_DIR case-insensitively", async () => {
  const windows = createCatalogCacheKey(undefined, "win32");
  const digest = (env: Record<string, string>) =>
    windows({
      scope: "global",
      launch: { command: "C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe", args: ["acp"], env },
    });
  for (const name of ["APPDATA", "AppData", "LOCALAPPDATA", "LocalAppData", "ANTIGRAVITY_APP_DATA_DIR", "antigravity_app_data_dir"]) {
    for (const value of ["relative\\path", ".\\local", "C:relative", "\\rooted"])
      assert.equal(await digest({ [name]: value }), undefined, `${name}=${value}`);
  }
  assert.match((await digest({
    AppData: "C:\\Users\\fixture\\AppData\\Roaming",
    LocalAppData: "C:\\Users\\fixture\\AppData\\Local",
    antigravity_app_data_dir: "C:/Users/fixture/.gemini/antigravity-cli",
  }))!, /^v1:[a-f0-9]{64}$/);
});
