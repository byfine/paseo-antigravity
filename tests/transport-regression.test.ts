import test, { type TestContext } from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { Writable } from "node:stream";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createTransport } from "../server/transport.ts";
import { posixOnly } from "./platform.ts";
const make = (code: string) =>
  createTransport(
    { command: process.execPath, args: ["-e", code], env: {} },
    { cwd: process.cwd(), env: {} },
    () => {},
  );
const prompt = { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as const;
const answer = { jsonrpc: "2.0", id: "permission", result: { outcome: { outcome: "selected", optionId: "yes" } } } as const;

test("issue 13: successful permission write immediately followed by exit 1 permits reconnect only", async test => {
  const t = make(`
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'session/prompt') console.log(JSON.stringify({jsonrpc:'2.0',id:'permission',
        method:'session/request_permission',params:{sessionId:'s',toolCall:{toolCallId:'call',name:'run_command'},
        options:[{kind:'allow_once',optionId:'yes'}]}}));
      if (m.result?.outcome.optionId === 'yes') process.exit(1);
    });`);
  test.after(() => t.close());
  t.watch.startTurn("turn");
  const writer = t.stream.writable.getWriter();
  await writer.write(prompt);
  await t.stream.readable.getReader().read();
  assert.equal(t.watch.crashSnapshot().pendingApprovals, 1);
  await writer.write(answer);
  await t.finished;
  t.watch.endTurn("turn", "failed");
  const result = t.crashEligibility();
  assert.equal(result.failureKind, "exit");
  assert.match(result.failureMessage!, /exit code 1/);
  assert.equal(result.intentionalClose, false);
  assert.equal(result.snapshot.approvedPendingOutcome, true);
  assert.equal(result.snapshot.pendingApprovals, 0);
  assert.equal(result.reconnect, true);
  assert.equal(result.autoContinue, false);
});

// Capture only this fixture's real pipe so the test controls callback ordering
// without relying on platform-specific pipe buffer sizes.
function controlled(test: TestContext, finalLine = "") {
  const spawn = test.mock.method(childProcess, "spawn");
  test.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const failures: string[] = [];
  const t = createTransport(
    { command: process.execPath, args: ["-e", `
      process.stdin.once("end", () => {
        if (${JSON.stringify(finalLine)}) console.log(${JSON.stringify(finalLine)});
        process.exitCode = 1;
      }).resume();`], env: {} },
    { cwd: process.cwd(), env: {} }, () => {}, undefined, message => failures.push(message),
  );
  spawn.mock.restore();
  syncBuiltinESMExports();
  test.after(() => t.close());
  const child = spawn.mock.calls[0].result!;
  const stdin = child.stdio[process.platform === "win32" ? 3 : 0] as Writable;
  t.watch.startTurn("turn");
  return { t, stdin, failures, writer: t.stream.writable.getWriter() };
}

for (const final of ["exit", "auth", "protocol", "response"]) {
  test(`pipe-first + ${final}: one original diagnosis and final evidence`, { timeout: 5000 }, async test => {
    const { t, stdin, failures, writer } = controlled(test, final === "auth" ? "https://accounts.google.com/PRIVATE"
      : final === "protocol" ? "PRIVATE" : final === "response" ?
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }) : "");
    await writer.write(prompt);
    stdin.emit("error", new Error("PRIVATE"));
    assert.equal(t.crashEligibility().candidate, false);
    stdin.end();
    await t.finished;
    const result = t.crashEligibility();
    assert.deepEqual(failures, ["Antigravity stdin pipe closed."]);
    assert.equal(result.failureKind, "pipe");
    assert.equal(result.failureMessage, failures[0]);
    assert.equal(result.candidate, final === "exit" || final === "response");
    assert.equal(result.autoContinue, final === "exit");
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  });
}

for (const mode of ["blocked", "error", "sync", "success", "reuse"]) {
  test(`elicitation write: ${mode} cannot release the wrong request`, { timeout: 5000 }, async test => {
    const { t, stdin, writer } = controlled(test);
    await writer.write(prompt);
    const ask = { jsonrpc: "2.0", id: "permission", method: "elicitation/create", params: { sessionId: "s" } } as const;
    t.watch.observe("in", ask, Date.now());
    let finish!: (error?: Error) => void;
    test.mock.method(stdin, "write", (_data: string, callback: typeof finish) => {
      if (mode === "sync") throw new Error("PRIVATE");
      finish = callback;
      return false;
    });
    const sent = writer.write({ jsonrpc: "2.0", id: "permission", result: { action: "accept" } });
    const settled = ["blocked", "error", "sync"].includes(mode) ? assert.rejects(sent, /pipe|closed/) : sent;
    await Promise.resolve();
    assert.equal(t.watch.crashSnapshot().pendingApprovals, 1);
    if (mode === "reuse") t.watch.observe("in", ask, Date.now());
    if (mode === "blocked") await t.close();
    if (mode !== "sync") finish(mode === "error" ? new Error("PRIVATE") : undefined);
    await settled;
    assert.equal(t.watch.crashSnapshot().pendingApprovals, mode === "success" ? 0 : 1);
    if (mode !== "blocked") stdin.end();
    await t.finished;
    const result = t.crashEligibility();
    assert.equal(result.intentionalClose, mode === "blocked");
    assert.equal(result.candidate, mode !== "sync" && mode !== "blocked");
    assert.equal(result.reconnect, mode === "success");
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  });
}

for (const mode of ["sync", "callback"]) test(`wire steer ${mode} write failure vetoes recovery`, async test => {
  const { t, stdin, writer } = controlled(test);
  await writer.write(prompt);
  test.mock.method(stdin, "write", (_data: string, callback: (error: Error) => void) => {
    if (mode === "sync") throw new Error("PRIVATE");
    callback(new Error("PRIVATE"));
  });
  assert.equal((await t.steerPrompt("s", [{ type: "text", text: "PRIVATE" }])).ok, false);
  await t.finished;
  const result = t.crashEligibility();
  assert.equal(result.failureKind, "pipe");
  assert.equal(result.vetoed, true);
  assert.equal(result.candidate, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test("late cleanup failure revokes an exit candidate without a second failure notification",
  posixOnly("injects a denied signal to the exited fixture's process group"), async test => {
    const failures: string[] = [], hints: string[] = [];
    let initiallyEligible = false;
    const t = createTransport(
      { command: process.execPath, args: ["-e", "process.exit(1)"], env: {} },
      { cwd: process.cwd(), env: {} }, message => hints.push(message), undefined,
      message => {
        failures.push(message);
        initiallyEligible = t.crashEligibility().candidate;
      },
    );
    test.after(() => t.close());
    const kill = process.kill;
    test.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals | number) => {
      if (pid === -t.pid! && initiallyEligible)
        throw Object.assign(new Error("PRIVATE"), { code: "EACCES" });
      return kill(pid, signal);
    });
    await t.finished;
    const final = t.crashEligibility();
    assert.equal(initiallyEligible, true);
    assert.equal(final.candidate, false);
    assert.equal(final.vetoed, true);
    assert.equal(final.failureKind, "exit");
    assert.match(final.failureMessage!, /exit code 1/);
    assert.deepEqual(failures, [final.failureMessage]);
    assert.match(hints[0], /signal denied by OS/);
    assert.doesNotMatch(JSON.stringify([final, hints]), /PRIVATE/);
  });

test("external signal is not an exit code", posixOnly("observes POSIX signal metadata"), async test => {
  const signal = make(`process.kill(process.pid, "SIGTERM")`);
  test.after(() => signal.close());
  await signal.finished;
  assert.match(signal.crashEligibility().failureMessage!, /signal SIGTERM/);
  assert.equal(signal.crashEligibility().candidate, false);
});

test("intentional close before exit and startup watchdog are never candidates", async test => {
  const intentional = make(`process.on("SIGTERM", () => process.exit(1));
    console.log('{"jsonrpc":"2.0","id":1,"result":{}}'); setInterval(()=>{},1000);`);
  test.after(() => intentional.close());
  await intentional.stream.readable.getReader().read();
  await intentional.close();
  assert.equal(intentional.crashEligibility().intentionalClose, true);
  assert.equal(intentional.crashEligibility().candidate, false);

  const timeout = createTransport(
    { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: {} },
    { cwd: process.cwd(), env: {} }, () => {}, { startup: 50, cancel: 100 },
  );
  test.after(() => timeout.close());
  await timeout.stream.writable.getWriter().write({ jsonrpc: "2.0", id: 1, method: "initialize" });
  await timeout.finished;
  assert.equal(timeout.crashEligibility().failureKind, "watchdog");
  assert.equal(timeout.crashEligibility().candidate, false);
});

test("flushes final UTF8 frame without newline", async () => {
  const t = make(
    `const x=Buffer.from(JSON.stringify({jsonrpc:'2.0',id:1,result:{text:'中文'}}));process.stdout.write(x.subarray(0,x.length-3));setTimeout(()=>process.stdout.write(x.subarray(x.length-3)),10);`,
  );
  try {
    const r = t.stream.readable.getReader();
    assert.deepEqual((await r.read()).value, {
      jsonrpc: "2.0",
      id: 1,
      result: { text: "中文" },
    });
    assert.equal((await r.read()).done, true);
  } finally {
    await t.close();
  }
});
// Windows equivalent with a native CLI: "Windows job: CLI closing stdin ..." in windows-job.test.ts.
const posixFd0 = process.platform === "win32" ? { skip: "Node on Windows cannot close its own fd 0 (libuv makes fs.closeSync(0) a no-op)" } : {};
test("stdin EPIPE cannot discard a final stdout reply", posixFd0, async () => {
  const t = make(
    `require('node:fs').closeSync(0);console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{ready:true}}));setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:{final:true}})),30);setTimeout(()=>process.exit(0),70);`,
  );
  try {
    const r = t.stream.readable.getReader();
    await r.read();
    await assert.rejects(
      t.stream.writable
        .getWriter()
        .write({ jsonrpc: "2.0", id: 5, method: "fixture", params: {} }),
    );
    assert.deepEqual((await r.read()).value, {
      jsonrpc: "2.0",
      id: 2,
      result: { final: true },
    });
    assert.equal((await r.read()).done, true);
    assert.equal(t.crashEligibility().candidate, false, "pipe then exit 0");
  } finally {
    await t.close();
  }
});
test(
  "slow consumer retains queued output beyond exit drain timeout",
  { timeout: 5000 },
  async () => {
    const t = make(
      `for(let i=0;i<4;i++)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:i,result:{text:'x'.repeat(100000)}})+'\\n');`,
    );
    try {
      const r = t.stream.readable.getReader();
      const got = [(await r.read()).value];
      await sleep(1200);
      while (true) {
        const n = await r.read();
        if (n.done) break;
        got.push(n.value);
      }
      assert.equal(got.length, 4);
      assert.deepEqual(
        got.map((m) => (m && "id" in m ? m.id : null)),
        [0, 1, 2, 3],
      );
    } finally {
      await t.close();
    }
  },
);
