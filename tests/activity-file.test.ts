import assert from "node:assert/strict";
import fs, { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { defaultTranscriptPath, JsonlFileReader, resolveChildTranscriptPath } from "../server/subagent-transcript";
import { createAntigravityActivityObserver, type ActivityObserverEvent } from "../server/subagents";
import { readSwarmBoardState, readSwarmMembersAndPlan } from "../server/swarm-state";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "activity-file-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const root = path.join(dir, "app");
  const swarm = path.join(root, "brain", "parent", ".system_generated", "swarm");
  const worker = defaultTranscriptPath(root, "worker");
  await mkdir(swarm, { recursive: true });
  await mkdir(path.dirname(worker), { recursive: true });
  return { dir, root, swarm, worker };
}

test("activity reads reject out-of-session URIs and non-regular files, but allow session logs", async t => {
  const { dir, root, worker } = await fixture(t);
  const outside = path.join(dir, "transcript.jsonl");
  await writeFile(outside, "outside\n");
  assert.equal(resolveChildTranscriptPath(root, "worker", pathToFileURL(outside).href), null);
  assert.deepEqual(await new JsonlFileReader(root, "worker", outside).readNewLines(), []);
  const reader = new JsonlFileReader(root, "worker");
  await mkdir(worker);
  assert.equal(await reader.seekToEnd(), "error");
  await rename(worker, worker + ".dir");
  await writeFile(worker, "inside\n");
  assert.deepEqual(await reader.readNewLines(), ["inside"]);
  assert.equal(await reader.seekToEnd(), "ok");
});

test("activity reads reject symlinks in the directory chain and at every leaf", {
  skip: process.platform === "win32" && "symlink privilege required",
}, async t => {
  const { dir, root, swarm, worker } = await fixture(t);
  const outside = path.join(dir, "outside");
  await mkdir(outside);
  for (const name of ["swarm.json", "members.json", "plan.json", "board.jsonl", "transcript.jsonl"]) {
    const source = path.join(outside, name);
    await writeFile(source, "{}\n");
    const dest = name === "transcript.jsonl" ? worker : path.join(swarm, name);
    await symlink(source, dest);
    if (dest === worker) {
      assert.equal(await new JsonlFileReader(root, "worker").seekToEnd(), "error");
    } else {
      await assert.rejects(readSwarmBoardState(root, "parent", { strict: true }), /Invalid activity file/);
      await rename(dest, dest + ".link");
    }
  }
  await rename(worker, worker + ".link");
  await writeFile(worker, "outside\n");
  const session = path.join(root, "brain", "worker");
  await rename(session, outside + "-session");
  await symlink(outside + "-session", session, "dir");
  assert.equal(await new JsonlFileReader(root, "worker").seekToEnd(), "error");
  await rename(swarm, swarm + ".old");
  await symlink(outside, swarm, "dir");
  assert.equal((await readSwarmMembersAndPlan(root, "parent")).status, "error");
  assert.equal(await readSwarmBoardState(root, "parent"), null);
});

for (const stage of ["open", "stat", "before-seek", "before-read"]) {
  test(`abort at ${stage} starts no further activity I/O except closing the handle`, async t => {
    const { root, worker } = await fixture(t);
    await writeFile(worker, "nonempty\n");
    const controller = new AbortController();
    const { open, realpath } = fs;
    const calls: string[] = [];
    t.mock.method(fs, "open", async (file: string, flags: number) => {
      const handle = await open(file, flags);
      calls.push("open");
      const stat = handle.stat.bind(handle), close = handle.close.bind(handle);
      t.mock.method(handle, "stat", async () => {
        calls.push("stat");
        const info = await stat();
        if (stage === "stat") controller.abort();
        return info;
      });
      t.mock.method(handle, "read", () => { calls.push("read"); throw new Error("unexpected read"); });
      t.mock.method(handle, "close", () => { calls.push("close"); return close(); });
      if (stage === "open") controller.abort();
      return handle;
    });
    t.mock.method(fs, "realpath", async (file: string) => {
      const resolved = await realpath(file);
      if (calls.length) {
        calls.push("realpath");
        // Let openActivityFile finish its final check, then abort before its caller resumes.
        queueMicrotask(() => queueMicrotask(() => controller.abort()));
      }
      return resolved;
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const reader = new JsonlFileReader(root, "worker");
    if (stage === "before-read") {
      assert.deepEqual(await reader.readNewLines(controller.signal), []);
      assert.equal(reader.lastRead, "error");
    } else {
      assert.equal(await reader.seekToEnd(controller.signal), "error");
    }
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(calls, stage === "open" ? ["open", "close"] : stage === "stat"
      ? ["open", "stat", "close"] : ["open", "stat", "realpath", "close"]);
  });
}

test("incremental JSONL discards oversized lines through newline across chunks and polls", async t => {
  const { root, worker } = await fixture(t);
  const reader = new JsonlFileReader(root, "worker");
  const max = "x".repeat(8 * 1024 * 1024);
  await writeFile(worker, max + "x\n" + max + "y".repeat(256 * 1024));
  assert.deepEqual(await reader.readNewLines(), []);
  await appendFile(worker, '{"not":"a line"}\nvalid\r\n');
  assert.deepEqual(await reader.readNewLines(), ["valid"]);
});

test("child board tool events redact inputs, outputs and failures at every lifecycle stage", async t => {
  const { root, swarm, worker } = await fixture(t);
  await writeFile(path.join(swarm, "members.json"), JSON.stringify({
    members: { w: { conversation_id: "worker", phase: "working" } },
  }));
  const names = ["swarm", "post_message", "read_board", "swarm_wait"];
  const steps = names.flatMap(name => ["DONE", "ERROR", "CANCELED"].flatMap(status => [
    { type: "PLANNER_RESPONSE", tool_calls: [{ name, args: { brief: "PRIVATE", text: "PRIVATE" } }] },
    { type: "GENERIC", status, content: "PRIVATE output", error: "PRIVATE error" },
  ]));
  await writeFile(worker, steps.map((step, step_index) => JSON.stringify({ ...step, step_index })).join("\n") + "\n");
  const events: ActivityObserverEvent[] = [];
  const observer = createAntigravityActivityObserver({
    sessionId: "s", nativeSessionId: "parent", cwd: root, history: "replay",
    launch: { command: "agy", args: ["--app-data-dir", root], env: {} },
    emit: event => events.push(event),
  }, { enabled: () => true })!;
  await observer.onReady();
  await observer.onClose();
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  for (const name of names) {
    for (const status of ["running", "completed", "failed", "canceled"]) {
      assert.ok(events.some(e => e.type === "timeline.item" && e.item.type === "tool_call" &&
        e.item.name === name && e.item.status === status), name + ":" + status);
    }
  }
});

function observeWorkers(t: TestContext, root: string) {
  const events: ActivityObserverEvent[] = [];
  const observer = createAntigravityActivityObserver({
    sessionId: "s", nativeSessionId: "parent", cwd: root, history: "skip",
    launch: { command: "agy", args: ["--app-data-dir", root], env: {} },
    emit: event => events.push(event),
  }, { enabled: () => true, pollIntervalMs: 60_000 })!;
  t.after(() => observer.onClose());
  return { events, poll: () => observer.onReady() };
}

test("a partial member list cannot retire a running worker", async t => {
  const { root, swarm, worker } = await fixture(t);
  const save = (role: string | null) => writeFile(path.join(swarm, "members.json"), JSON.stringify({ members: {
    w: { conversation_id: "worker", phase: "working", role },
    other: { conversation_id: "other", phase: "waiting" },
  } }));
  await save("author");
  const { events, poll } = observeWorkers(t, root);
  await poll();
  await save(null);
  const partial = await readSwarmMembersAndPlan(root, "parent");
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.members.map(m => m.name), ["other"]);
  await poll();
  await save("author");
  await writeFile(worker, '{"type":"PLANNER_RESPONSE","content":"still-live"}\n');
  await poll();
  assert.equal(events.filter(e => e.type === "session.opened" && e.sessionId === "worker").length, 1);
  assert.ok(!events.some(e => e.type === "session.closed"));
  assert.match(JSON.stringify(events), /still-live/);
});

test("removing a worker with a persistent EOF error unblocks the replacement baseline", async t => {
  const { root, swarm, worker } = await fixture(t);
  const save = (id: string) => writeFile(path.join(swarm, "members.json"), JSON.stringify({
    members: { w: { conversation_id: id, phase: "working" } },
  }));
  await mkdir(worker); // Not a regular file; every seek on this reader fails.
  await save("worker");
  const seek = t.mock.method(JsonlFileReader.prototype, "seekToEnd");
  const reads = t.mock.method(JsonlFileReader.prototype, "readNewLines");
  const { events, poll } = observeWorkers(t, root);
  await poll();
  assert.ok(seek.mock.callCount() > 0);
  const retired = seek.mock.calls[0]!.this;
  assert.equal(events.length, 0);
  const next = defaultTranscriptPath(root, "replacement");
  await mkdir(path.dirname(next), { recursive: true });
  await writeFile(next, '{"type":"PLANNER_RESPONSE","content":"old-private"}\n');
  await save("replacement");
  seek.mock.resetCalls();
  reads.mock.resetCalls();
  await poll();
  assert.ok(events.some(e => e.type === "session.opened" && e.sessionId === "replacement"));
  await appendFile(next, '{"type":"PLANNER_RESPONSE","content":"new-live"}\n');
  await poll();
  assert.ok(![...seek.mock.calls, ...reads.mock.calls].some(call => call.this === retired));
  assert.doesNotMatch(JSON.stringify(events), /old-private/);
  assert.match(JSON.stringify(events), /new-live/);
});

for (const failure of ["worker", "members", "partial members"]) {
  test(`re-enable retries a failed ${failure} baseline silently before publishing`, async t => {
    const { root, swarm, worker } = await fixture(t);
    const members = path.join(swarm, "members.json");
    const events: ActivityObserverEvent[] = [];
    const observer = createAntigravityActivityObserver({
      sessionId: "s", nativeSessionId: "parent", cwd: root, history: "skip",
      launch: { command: "agy", args: ["--app-data-dir", root], env: {} },
      emit: event => events.push(event),
    }, { enabled: () => true, pollIntervalMs: 10 })!;
    try {
      await observer.onReady();
      observer.setEnabled(false);
      await writeFile(members, JSON.stringify({ members: { w: { conversation_id: "worker", phase: "working" } } }));
      const line = (content: string) => JSON.stringify({ type: "PLANNER_RESPONSE", content }) + "\n";
      await writeFile(worker, line("old-private"));
      const seek = JsonlFileReader.prototype.seekToEnd;
      let blocked = true;
      if (failure === "worker") {
        t.mock.method(JsonlFileReader.prototype, "seekToEnd", async function (this: JsonlFileReader) {
          return blocked ? "error" : seek.call(this);
        });
      } else {
        await rename(members, members + ".saved");
        await writeFile(members, failure === "members" ? "{" : JSON.stringify({ members: {
          w: { conversation_id: "worker", phase: "working", role: null },
        } }));
      }
      observer.setEnabled(true);
      await observer.onReady();
      assert.deepEqual(events, []);
      blocked = false;
      if (failure !== "worker") await rename(members + ".saved", members);
      const wait = async (text: string) => {
        for (let i = 0; i < 300 && !JSON.stringify(events).includes(text); i++) await sleep(10);
        assert.ok(JSON.stringify(events).includes(text), text);
      };
      await wait("session.opened");
      await appendFile(worker, line("new-live"));
      await wait("new-live");
      assert.doesNotMatch(JSON.stringify(events), /old-private/);
    } finally {
      await observer.onClose();
    }
  });
}
