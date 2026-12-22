import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createTransport } from "../server/transport.ts";
import { compileHelper, helperDirectory, prepareWindowsHelper, quoteWindowsArg, windowsCommandLine, WindowsHelperError } from "../server/windows-job.ts";

const win = process.platform !== "win32" ? { skip: "Windows only" } : {};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const launch = (command: string, args: string[]) =>
  createTransport(
    { command, args, env: process.env as Record<string, string> },
    { cwd: process.cwd(), env: {} },
    () => {},
  );
const make = (code: string, extra: string[] = []) => launch(process.execPath, ["-e", code, ...extra]);
const first = async (t: ReturnType<typeof make>) =>
  (await t.stream.readable.getReader().read()).value as { result: Record<string, unknown> };
const tempDir = (t: test.TestContext) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "agy-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};
const errno = (code: string) => Object.assign(new Error(code), { code });

test("Windows command line preserves empty arguments, whitespace, quotes and backslash runs", () => {
  assert.equal(quoteWindowsArg(""), '""');
  assert.equal(quoteWindowsArg("plain\\path\\"), "plain\\path\\");
  assert.equal(quoteWindowsArg("a b"), '"a b"');
  assert.equal(quoteWindowsArg("a\tb"), '"a\tb"');
  assert.equal(quoteWindowsArg('say "hi"'), String.raw`"say \"hi\""`);
  assert.equal(quoteWindowsArg("C:\\Program Files\\"), String.raw`"C:\Program Files\\"`);
  // Two backslashes before a literal quote become five; an internal run stays untouched.
  assert.equal(quoteWindowsArg(String.raw`a\\b\\"c`), String.raw`"a\\b\\\\\"c"`);
});

test("batch shims use a single quoted command with literal metacharacters and disabled delayed expansion", () => {
  for (const ext of ["Cmd", "BAT"]) {
    const path = "C:\\A & B\\agy." + ext;
    const args = ["", "a & echo pwned", "%PATH%", "!x!^|<>()", 'a"&b', "end\\"];
    const command = windowsCommandLine(path, args, "C:\\Program Files\\cmd.exe");
    assert.equal(command, '"C:\\Program Files\\cmd.exe" /e:on /v:off /d /s /c ""' + path +
      '" "" "a & echo pwned" "%%cd:~,%PATH%%cd:~,%" "!x!^|<>()" "a""&b" "end\\\\""');
    for (const invalid of ["", "  ", "relative\\cmd.exe", 'C:\\bad"cmd.exe'])
      assert.match(windowsCommandLine(path, [], invalid), /^cmd\.exe /);
  }
  assert.equal(windowsCommandLine("agy.exe", ["&", "x y"]), 'agy.exe & "x y"');
  for (const invalid of ["\r", "\n", "\0"]) {
    assert.throws(() => windowsCommandLine("secret" + invalid + ".cmd", []), WindowsHelperError);
    assert.throws(() => windowsCommandLine("agy.bat", ["secret" + invalid]), WindowsHelperError);
  }
  assert.throws(() => windowsCommandLine('a"b.cmd', []), WindowsHelperError);
  assert.throws(() => windowsCommandLine("agy.cmd", ["x".repeat(8192)]), WindowsHelperError);
});

test("batch shims reject backslash-quote runs without exposing the argument; native argv stays supported", () => {
  for (const arg of ['a\\"b', 'a\\" & echo ok', 'a\\\\"b', 'a\\\\\\"b']) {
    for (const shim of ["agy.cmd", "agy.BAT"]) {
      assert.throws(() => windowsCommandLine(shim, ["acp", arg]),
        (e: Error) => e instanceof WindowsHelperError && !e.message.includes(arg));
    }
    assert.equal(windowsCommandLine("agy.exe", [arg]), "agy.exe " + quoteWindowsArg(arg));
  }
});

// --- helper preparation (portable: compile is stubbed unless noted) ---

const checksum = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const stub = { compile: async (out: string) => writeFileSync(out, "MZfixture"), rename: renameSync };
const published = (dir: string, path: string) => {
  const name = path.slice(dir.length + 1);
  assert.deepEqual(readdirSync(dir).sort(), [name, name + ".sha256"]);
  assert.equal(readFileSync(path + ".sha256", "utf8"), createHash("sha256").update(readFileSync(path)).digest("hex"));
};

test("helper directory prefers absolute local app data, profile cache, then a dedicated temp folder", t => {
  const root = tempDir(t);
  const suffix = join("better-paseo-antigravity", "helpers");
  assert.equal(helperDirectory(root), join(root, suffix));
  assert.equal(helperDirectory("relative", () => root), join(root, ".cache", suffix));
  assert.equal(helperDirectory(join(root, "missing"), () => root), join(root, ".cache", suffix));
  const file = join(root, "file");
  writeFileSync(file, "not a directory");
  assert.equal(helperDirectory(file, () => root), join(root, ".cache", suffix));
  assert.equal(helperDirectory(" ", () => { throw Error(); }), join(realpathSync(tmpdir()), "better-paseo-antigravity-helpers"));
});

test("system directory aliases resolve before the plugin-owned cache path is created", async t => {
  const root = tempDir(t);
  const alias = join(tempDir(t), "profile");
  symlinkSync(root, alias, "junction");
  for (const [dir, base] of [[helperDirectory(alias), root], [helperDirectory("", () => alias), join(root, ".cache")]]) {
    assert.equal(dir, join(base, "better-paseo-antigravity", "helpers"));
    published(dir, await compileHelper(dir, stub));
  }
});

test("an abandoned empty lock is reclaimed before waiting for the compiler", { timeout: 3000 }, async t => {
  const dir = tempDir(t);
  const path = await compileHelper(dir, stub);
  rmSync(path);
  const lock = path + ".lock";
  mkdirSync(lock);
  const stale = new Date(Date.now() - 71_000);
  utimesSync(lock, stale, stale);
  let started = false;
  const build = compileHelper(dir, { ...stub, compile: async out => { started = true; await stub.compile(out); } });
  assert.equal(started, true);
  published(dir, await build);
});

test("a displaced compiler neither publishes nor removes a replacement lock", async t => {
  const dir = tempDir(t);
  const path = await compileHelper(dir, stub);
  rmSync(path);
  const lock = path + ".lock";
  await assert.rejects(compileHelper(dir, {
    ...stub,
    compile: async out => {
      renameSync(lock, lock + ".old");
      mkdirSync(lock);
      await stub.compile(out);
    },
  }), WindowsHelperError);
  assert.equal(existsSync(path), false);
  assert.ok(lstatSync(lock).isDirectory());
});

test("stale nonempty locks, files and links are never removed or followed", { timeout: 3000 }, async t => {
  for (const kind of ["nonempty", "file", "link"]) {
    const dir = tempDir(t);
    const path = await compileHelper(dir, stub);
    rmSync(path);
    const lock = path + ".lock";
    const outside = tempDir(t);
    const stale = new Date(Date.now() - 71_000);
    if (kind === "link") {
      utimesSync(outside, stale, stale);
      symlinkSync(outside, lock, "junction");
    } else {
      if (kind === "nonempty") mkdirSync(lock);
      writeFileSync(kind === "file" ? lock : join(lock, "marker"), "untouched");
      utimesSync(lock, stale, stale);
    }
    await assert.rejects(compileHelper(dir, stub), WindowsHelperError);
    if (kind === "link") {
      assert.ok(lstatSync(lock).isSymbolicLink());
      assert.deepEqual(readdirSync(outside), []);
    } else assert.equal(readFileSync(kind === "file" ? lock : join(lock, "marker"), "utf8"), "untouched");
    assert.equal(existsSync(path), false);
  }
});

test("job cache rebuilds missing, damaged and mismatched pairs, including non-PE with matching hash", async t => {
  const dir = join(tempDir(t), "new", "helpers");
  let builds = 0;
  const deps = { ...stub, compile: async (out: string) => { builds++; await stub.compile(out); } };
  const path = await compileHelper(dir, deps);
  const sidecar = path + ".sha256";
  for (const corrupt of [
    () => rmSync(sidecar), () => writeFileSync(path, "MZtampered"), () => writeFileSync(sidecar, "bad"),
    () => { writeFileSync(path, "broken"); writeFileSync(sidecar, checksum("broken")); },
    () => rmSync(path),
  ]) {
    corrupt();
    const before = builds;
    assert.equal(await compileHelper(dir, deps), path);
    assert.equal(builds, before + 1);
    published(dir, path);
    assert.equal(readFileSync(path, "utf8"), "MZfixture");
  }
});

test("job cache never writes through directory, helper or checksum links", async t => {
  const root = tempDir(t);
  const dir = join(root, "helpers");
  const path = await compileHelper(dir, stub);
  const outside = tempDir(t);
  const marker = join(outside, "untouched");
  writeFileSync(marker, "safe");
  for (const entry of [join(root, "alias"), path, path + ".sha256"]) {
    rmSync(entry, { force: true });
    const folder = entry.endsWith("alias") || process.platform === "win32";
    symlinkSync(folder ? outside : marker, entry, folder ? "junction" : "file");
    const cache = entry.endsWith("alias") ? join(entry, "nested") : dir;
    await assert.rejects(compileHelper(cache, stub), WindowsHelperError);
    assert.deepEqual(readdirSync(outside), ["untouched"]);
    assert.equal(readFileSync(marker, "utf8"), "safe");
    rmSync(entry);
    await compileHelper(dir, stub);
  }
});

test("concurrent cold compiles publish one pair; invalid outputs and errors stay private", async t => {
  const dir = tempDir(t);
  for (const compile of [async () => {}, async (out: string) => writeFileSync(out, "bad"),
    async (out: string) => { throw new Error(out); }]) {
    await assert.rejects(compileHelper(dir, { ...stub, compile }), (e: Error) =>
      e instanceof WindowsHelperError && !e.message.includes(dir));
    assert.deepEqual(readdirSync(dir), []);
  }
  let builds = 0;
  const deps = { ...stub, compile: async (out: string) => { builds++; await sleep(10); await stub.compile(out); } };
  const [a, b] = await Promise.all([compileHelper(dir, deps), compileHelper(dir, deps)]);
  assert.equal(a, b);
  assert.equal(builds, 1);
  published(dir, a);
});

test("Windows job: cold compile publishes the helper and leaves no partial", { ...win, timeout: 90000 }, async (t) => {
  const dir = tempDir(t);
  const path = await compileHelper(dir); // real PowerShell Add-Type
  assert.ok(existsSync(path) && path.endsWith(".exe"));
  published(dir, path);
});

test("Windows job: an existing helper is reused without compiling", async (t) => {
  const dir = tempDir(t);
  let compiles = 0;
  const deps = { compile: async (out: string) => (compiles++, writeFileSync(out, "MZfixture")), rename: renameSync };
  const path = await compileHelper(dir, deps);
  const mtime = statSync(path).mtimeMs;
  assert.equal(await compileHelper(dir, deps), path);
  assert.equal(compiles, 1);
  assert.equal(statSync(path).mtimeMs, mtime);
});

test("Windows job: rename failure without a published helper fails explicitly", async (t) => {
  const dir = tempDir(t);
  await assert.rejects(
    compileHelper(dir, {
      compile: stub.compile,
      rename: () => { throw errno("EACCES"); },
    }),
    (error: unknown) =>
      error instanceof WindowsHelperError &&
      /Failed to prepare Windows process cleanup \(Job Object helper publish failed, EACCES\)/.test(error.message),
  );
  assert.deepEqual(readdirSync(dir), []); // no partial, no target
});

test("Windows job: a concurrent winner's published helper is accepted", async (t) => {
  const dir = tempDir(t);
  const path = await compileHelper(dir, {
    compile: stub.compile,
    rename: (_from, to) => {
      writeFileSync(to, "MZwinner");
      writeFileSync(to + ".sha256", checksum("MZwinner")); // another process published first
      throw errno("EPERM");
    },
  });
  published(dir, path);
  assert.equal(readFileSync(path, "utf8"), "MZwinner");
});

test("Windows job: compile failure fails explicitly and leaves no partial", async (t) => {
  const dir = tempDir(t);
  await assert.rejects(
    compileHelper(dir, {
      compile: async (out) => { writeFileSync(out, "half"); throw new Error("compile failed"); },
      rename: renameSync,
    }),
    /compile failed/,
  );
  assert.deepEqual(readdirSync(dir), []);
});

test("Windows job: preparation is single-flight", win, async () => {
  const [a, b] = await Promise.all([prepareWindowsHelper(), prepareWindowsHelper()]);
  assert.equal(a, b);
  assert.ok(existsSync(a));
});

// --- launching through the helper ---

test("Windows job: args survive quoting, stdio is the CLI's own, launch env does not leak", { ...win, timeout: 20000 }, async () => {
  const tricky = ["a b", 'say "hi"', "trailing\\", "C:\\path with space\\", ""];
  const t = make(
    `console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{argv:process.argv.slice(1),leaked:Object.keys(process.env).filter(k=>k.startsWith('PASEO_JOB_'))}}))`,
    tricky,
  );
  try {
    const { result } = await first(t);
    assert.deepEqual(result.argv, tricky);
    assert.deepEqual(result.leaked, []);
  } finally {
    await t.close();
  }
});

test("Windows job: bidirectional ACP traffic", { ...win, timeout: 20000 }, async () => {
  const t = make(
    `require('node:readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{echo:m.params.n}}))})`,
  );
  try {
    const r = t.stream.readable.getReader(), w = t.stream.writable.getWriter();
    for (let n = 1; n <= 3; n++) {
      await w.write({ jsonrpc: "2.0", id: n, method: "echo", params: { n } } as never);
      assert.deepEqual((await r.read()).value, { jsonrpc: "2.0", id: n, result: { echo: n } });
    }
  } finally {
    await t.close();
  }
});

test("Windows job: CLI start failure keeps its root cause", { ...win, timeout: 20000 }, async () => {
  const t = launch("C:\\nonexistent\\agy.exe", []);
  try {
    await assert.rejects(t.stream.readable.getReader().read(), /start official agy/i);
  } finally {
    await t.close();
  }
});

// Pipe lifecycle must match a direct spawn: the helper keeps no copy of the CLI's pipes.
// Local runs without gcc skip these; CI never does (the job fails instead).
const gcc = process.platform === "win32" && spawnSync("gcc", ["--version"]).status === 0;
const native = process.platform !== "win32" ? win : !gcc && !process.env.CI ? { skip: "needs gcc for the native CLI fixture" } : {};
let fixtureDir: string | undefined, fixture: string | undefined;
after(() => fixtureDir && rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const nativeCli = () => {
  if (!fixture) {
    fixtureDir = mkdtempSync(join(tmpdir(), "agy-cli-"));
    const out = join(fixtureDir, "cli.exe");
    const r = spawnSync("gcc", ["-O1", "-o", out, join(import.meta.dirname, "windows-cli-fixture.c")]);
    assert.equal(r.status, 0, `gcc failed: ${r.error ?? r.stderr}`);
    fixture = out;
  }
  return fixture;
};

test("Windows job: CLI closing stdin rejects writes and keeps its final stdout reply", { ...native, timeout: 30000 }, async () => {
  const tr = launch(nativeCli(), ["stdin", "10000"]);
  try {
    const r = tr.stream.readable.getReader();
    await r.read();
    await sleep(100);
    await assert.rejects(tr.stream.writable.getWriter().write({ jsonrpc: "2.0", id: 5, method: "fixture", params: {} } as never));
    assert.deepEqual((await r.read()).value, { jsonrpc: "2.0", id: 2, result: { final: true } });
    assert.equal((await r.read()).done, true);
  } finally {
    await tr.close();
  }
});

test("Windows job: CLI closing stdout while alive ends the stream", { ...native, timeout: 30000 }, async () => {
  const tr = launch(nativeCli(), ["stdout", "10000"]);
  try {
    const r = tr.stream.readable.getReader();
    await r.read();
    const started = Date.now();
    assert.equal((await r.read()).done, true); // EOF long before the CLI exits
    assert.ok(Date.now() - started < 2000);
    assert.equal(tr.usable, false);
  } finally {
    await tr.close();
  }
});

// The kernel ends job members asynchronously; close() must still wait for the CLI
// itself, as POSIX cleanup waits for the process group.
test("Windows job: Stop resolves only after the CLI itself has exited", { ...win, timeout: 60000 }, async () => {
  for (let i = 0; i < 5; i++) {
    const t = make(`console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:process.pid}}));setInterval(()=>{},1000)`);
    const pid = (await first(t)).result.pid as number;
    await t.close();
    assert.equal(alive(pid), false, `CLI ${pid} outlived close() on run ${i + 1}`);
  }
});

// detached keeps the grandchild out of the launcher's own libuv job, like a non-Node CLI.
const spawnGrandchild = (exitAfterMs?: number) =>
  `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});` +
  `console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{pid:c.pid}}));` +
  (exitAfterMs === undefined ? "setInterval(()=>{},1000);" : `setTimeout(()=>process.exit(0),${exitAfterMs});`);

test("Windows job: trusted batch shim forwards literal argv and Stop kills its descendants", { ...win, timeout: 20000 }, async ctx => {
  const dir = tempDir(ctx);
  const shim = join(dir, "test & shim.cmd");
  const script = join(dir, "cli.cjs");
  writeFileSync(shim, '@echo off\r\n"' + process.execPath + '" "%~dp0cli.cjs" %*\r\n');
  writeFileSync(script, spawnGrandchild().replace("pid:c.pid", "pid:c.pid,argv:process.argv.slice(2)"));
  const args = ["a b", "", "& echo pwned", "%PATH%", "!PATH!", "^|<>()", 'say "hi" & echo ok', "C:\\end\\"];
  const tr = launch(shim, args);
  let pid: number | undefined;
  try {
    const { result } = await first(tr);
    pid = result.pid as number;
    assert.equal(alive(pid), true);
    assert.deepEqual(result.argv, args);
    await tr.close();
    await sleep(200);
    assert.equal(alive(pid), false);
  } finally {
    if (pid && alive(pid)) process.kill(pid);
    await tr.close();
  }
});

for (const launcherExits of [true, false]) {
  test(`Windows job: grandchild dies (launcher ${launcherExits ? "exits first" : "closed by Stop"})`, { ...win, timeout: 20000 }, async () => {
    const t = make(spawnGrandchild(launcherExits ? 100 : undefined));
    const pid = (await first(t)).result.pid as number;
    try {
      if (launcherExits) await sleep(800); // orphaned; the helper exits and closes the job
      else {
        assert.equal(alive(pid), true);
        await t.close();
        await sleep(200);
      }
      assert.equal(alive(pid), false);
    } finally {
      if (alive(pid)) process.kill(pid);
      await t.close();
    }
  });
}
