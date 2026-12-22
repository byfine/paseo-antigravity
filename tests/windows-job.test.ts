import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createTransport } from "../server/transport.ts";
import { compileHelper, prepareWindowsHelper, quoteWindowsArg, WindowsHelperError } from "../server/windows-job.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "agy-job-"));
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

// --- helper preparation (portable: compile is stubbed unless noted) ---

test("Windows job: cold compile publishes the helper and leaves no partial", { ...win, timeout: 90000 }, async (t) => {
  const dir = tempDir(t);
  const path = await compileHelper(dir); // real PowerShell Add-Type
  assert.ok(existsSync(path) && path.endsWith(".exe"));
  assert.deepEqual(readdirSync(dir), [path.slice(dir.length + 1)]);
});

test("Windows job: an existing helper is reused without compiling", async (t) => {
  const dir = tempDir(t);
  let compiles = 0;
  const deps = { compile: async (out: string) => (compiles++, writeFileSync(out, "exe")), rename: renameSync };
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
      compile: async (out) => writeFileSync(out, "exe"),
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
    compile: async (out) => writeFileSync(out, "exe"),
    rename: (_from, to) => {
      writeFileSync(to, "winner"); // another process published first
      throw errno("EPERM");
    },
  });
  assert.deepEqual(readdirSync(dir), [path.slice(dir.length + 1)]);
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
