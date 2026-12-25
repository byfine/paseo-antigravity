import test from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { Writable } from "node:stream";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createTransport } from "../server/transport.ts";
const make = (code: string) =>
  createTransport(
    { command: process.execPath, args: ["-e", code], env: {} },
    { cwd: process.cwd(), env: {} },
    () => {},
  );

for (const mode of ["blocked", "error", "sync", "success", "reuse"]) {
  test(`approval stdin delivery: ${mode}`, { timeout: 5000 }, async test => {
    // Control only the fixture pipe's callback, independently of OS buffer sizes.
    const spawn = test.mock.method(childProcess, "spawn");
    syncBuiltinESMExports();
    let t: ReturnType<typeof make>;
    try {
      t = make("process.stdin.resume()");
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
    test.after(() => t.close());
    const child = spawn.mock.calls[0].result!;
    const stdin = child.stdio[process.platform === "win32" ? 3 : 0] as Writable;
    const writer = t.stream.writable.getWriter();
    const ask = { jsonrpc: "2.0", id: "p", method: "elicitation/create", params: { sessionId: "s" } } as const;
    t.watch.observe("in", ask, Date.now());
    let finish!: (error?: Error) => void;
    let entered!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const write = test.mock.method(stdin, "write", (_data: string, callback: typeof finish) => {
      entered();
      if (mode === "sync") throw new Error("PRIVATE");
      finish = callback;
      return false;
    });
    const sent = writer.write({ jsonrpc: "2.0", id: "p", result: { action: "accept" } });
    const settled = ["blocked", "error", "sync"].includes(mode) ? assert.rejects(sent, /pipe|closed/) : sent;
    await writing;
    assert.equal(t.watch.canContinue(), false);
    if (mode === "reuse") t.watch.observe("in", ask, Date.now());
    if (mode === "blocked") await t.close();
    if (mode !== "sync") finish(mode === "error" ? new Error("PRIVATE") : undefined);
    await settled;
    assert.equal(t.watch.canContinue(), mode === "success");
    if (mode === "reuse") {
      write.mock.restore();
      await writer.write({ jsonrpc: "2.0", id: "p", result: { action: "decline" } });
      assert.equal(t.watch.canContinue(), true);
    }
  });
}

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
