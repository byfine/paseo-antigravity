import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { Watch, defaults, turnMetadata } from "../server/watch.ts";

function setup(t: test.TestContext, blockedNotice?: number) {
  t.mock.method(console, "log", () => {});
  const w = new Watch({ startup: 1_000_000, cancel: 1_000_000, stall: 10, blockedNotice });
  const frame = (direction: "in" | "out", data: object, at = 10) =>
    w.observe(direction, { jsonrpc: "2.0", ...data } as AcpStreamMessage, at);
  const prompt = (id: number, sessionId = "s") =>
    frame("out", { id, method: "session/prompt", params: { sessionId } }, w.turn?.startedAt);
  const update = (update: object, at = 10, sessionId = "s") =>
    frame("in", { method: "session/update", params: { sessionId, update } }, at);
  const text = (at = 10, value = "reply") => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } }, at);
  const tool = (extra: object = {}, at = 10) => update({
    sessionUpdate: "tool_call", toolCallId: "cmd", status: "in_progress", name: "run_command", ...extra,
  }, at);
  w.startTurn("one", 0);
  prompt(1);
  return { w, frame, prompt, update, text, tool };
}

test("blocked notice uses wire order, not timestamps or trailingText, and preserves background safety", t => {
  const { w, tool, text, update } = setup(t);
  assert.equal(defaults.blockedNotice, 300_000);
  tool({ rawOutput: "Tool is running as a background task; task id: PRIVATE" });
  text();
  tool({ toolCallId: "another", status: "completed" });
  update({ sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "in_progress" });
  const before = turnMetadata(w.turn!);
  assert.equal(before.trailingText, false);
  assert.deepEqual(w.check(300_009), {});
  assert.deepEqual(w.check(300_010), { blockedTurn: "one" });
  assert.deepEqual(w.check(300_010), {}, "already latched before delivery");
  text(300_020);
  assert.deepEqual(w.check(700_000), {});
  assert.equal(w.turn!.canceled, false);
  w.finishTool("s", "cmd", 700_000);
  assert.deepEqual(w.check(800_000), {}, "the background guard is still active");
  w.endTurn("one");
  assert.equal(w.canContinue(), false);
});

test("only an open command started before the reply qualifies, even for several tools in the same tick", t => {
  const { w, text, tool, update } = setup(t, 100);
  tool(); text(); tool({ toolCallId: "later" });
  update({ sessionUpdate: "tool_call_update", toolCallId: "cmd", status: "completed" });
  text(10, " \n");
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  assert.deepEqual(w.check(110), {});
  text(111);
  assert.deepEqual(w.check(211), { blockedTurn: "one" });
});

for (const [kind, extra] of Object.entries({
  daemon: { rawInput: { IsDaemon: true } },
  cron: { name: "schedule", rawInput: { CronExpression: "* * * * *" } },
  timer: { name: "schedule", rawInput: { DurationSeconds: 600, TimerCondition: "any" } },
  agent: { name: "invoke_subagent" },
  guard: { status: "completed", rawOutput: "Tool is running as a background task" },
  completed: { status: "completed" }, failed: { status: "failed" }, cancelled: { status: "cancelled" },
})) test(`not a blocked command: ${kind}`, t => {
  const { w, text, tool } = setup(t, 100);
  tool(extra); text();
  assert.equal(w.check(500).blockedTurn, undefined);
});

for (const kind of ["approval", "elicitation", "permission-daemon", "replay", "stop", "wire-cancel", "replaced",
  "deferred", "steered", "overlapping", "end", "dispose", "old-tool", "old-message", "other-session"])
  test(`blocked notice excludes ${kind}`, t => {
    const { w, frame, update, text, tool, prompt } = setup(t, 100);
    tool();
    if (kind === "old-tool" || kind === "old-message") {
      update({ sessionUpdate: "agent_message_chunk", messageId: "old", content: { type: "text", text: "old" } });
      w.endTurn("one"); w.startTurn("two", 10); prompt(2);
      if (kind === "old-message") {
        tool({ toolCallId: "new" });
        update({ sessionUpdate: "agent_message_chunk", messageId: "old", content: { type: "text", text: "echo" } });
      } else text();
    } else if (kind === "other-session") {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "other" } }, 10, "other");
    } else text();
    switch (kind) {
      case "approval": case "permission-daemon": case "elicitation":
        frame("in", { id: 9, method: kind === "elicitation" ? "elicitation/create" : "session/request_permission",
          params: { sessionId: "s", toolCall: { toolCallId: "cmd", name: "run_command", rawInput: { IsDaemon: kind === "permission-daemon" } } } });
        if (kind === "permission-daemon") frame("out", { id: 9, result: {} });
        break;
      case "replay": frame("out", { id: 3, method: "session/load", params: { sessionId: "s" } }); break;
      case "stop": w.requestStop(10); break;
      case "wire-cancel": frame("out", { method: "session/cancel", params: { sessionId: "s" } }); break;
      case "replaced": w.turn!.replaced = true; break;
      case "deferred": case "steered":
        frame("in", { id: 1, result: { stopReason: "end_turn" } });
        if (kind === "steered") prompt(2);
        break;
      case "overlapping": prompt(2); break;
      case "end": w.endTurn("one"); break;
      case "dispose": w.dispose(); break;
    }
    assert.equal(w.check(500).blockedTurn, undefined);
  });

for (const status of ["completed", "failed", "cancelled"]) test(`compaction suppresses notice until ${status}`, t => {
  const { w, tool, text, update } = setup(t, 100);
  tool(); text();
  update({ sessionUpdate: "compaction_update", status: "in_progress" });
  assert.deepEqual(w.check(110), {});
  update({ sessionUpdate: "compaction_update", status }, 120);
  assert.equal(w.turn!.compacted, status === "completed");
  assert.deepEqual(w.check(219), {});
  assert.deepEqual(w.check(220), { blockedTurn: "one" });
});

for (const now of [0, 50_000]) test(`blocked clock rebases with activity at ${now}`, t => {
  const { w, text, tool } = setup(t, 100);
  tool(); text();
  w.resume(now, 50);
  assert.deepEqual(w.check(now + 99), {});
  assert.deepEqual(w.check(now + 100), { blockedTurn: "one" });
});

test("count only prompts owned by the current turn and native session; reset notice at turn boundary", t => {
  const { w, tool, text, prompt } = setup(t, 100);
  tool(); text();
  assert.deepEqual(w.check(110), { blockedTurn: "one" });
  w.endTurn("one"); w.startTurn("two", 110);
  prompt(2, "other"); prompt(3);
  tool({ toolCallId: "new" }, 115); text(120);
  assert.deepEqual(w.check(220), { blockedTurn: "two" });
});
