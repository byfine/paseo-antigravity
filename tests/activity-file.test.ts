import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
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
  t.after(() => rm(dir, { recursive: true, force: true }));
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

for (const failure of ["worker", "members"]) {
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
        await writeFile(members, "{");
      }
      observer.setEnabled(true);
      await observer.onReady();
      assert.deepEqual(events, []);
      blocked = false;
      if (failure === "members") await rename(members + ".saved", members);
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
