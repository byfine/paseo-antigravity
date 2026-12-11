import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { Watch } from "../server/watch.ts";

const child = "deadbeef-1234-abcd-9876-0123456789ab:tool";
function harness() {
  const w = new Watch({ startup: 10000, cancel: 50, stall: 100 });
  const frame = (direction: "in" | "out", message: object, at: number) =>
    w.observe(direction, { jsonrpc: "2.0", ...message } as AcpStreamMessage, at);
  const tool = (toolCallId: string, status: string, at: number, name = "run_command") =>
    frame("in", { method: "session/update", params: { sessionId: "s", update: {
      sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update", toolCallId, name, status,
    } } }, at);
  const approval = (at: number) => frame("in", { id: "approval", method: "session/request_permission",
    params: { sessionId: "s", toolCall: { toolCallId: child, name: "invoke_subagent" } } }, at);
  const prompt = () => {
    w.startTurn("turn", 0);
    frame("out", { id: 1, method: "session/prompt", params: { sessionId: "s" } }, 0);
  };
  return { w, frame, tool, approval, prompt };
}

test("relayed updates create no parent progress, results, open tools or trailing-text changes", () => {
  const { w, frame, tool, prompt } = harness();
  prompt();
  tool(child, "pending", 10);
  assert.deepEqual(w.turnProgress("turn"), { resumed: false, progress: false });
  assert.deepEqual(w.check(100), { stall: "turn" }, "no openTools residue without finishTool");
  frame("in", { method: "session/update", params: { sessionId: "s", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A parent reply" },
  } } }, 101);
  for (const status of ["in_progress", "completed", "failed"]) tool(child, status, 102);
  assert.equal(w.turn!.trailingText, true);
  assert.equal(w.turn!.results, 0);
  assert.equal(w.turn!.completed, 0);
  assert.equal(w.turn!.failed, 0);
  tool("parent", "completed", 103, "read_file");
  assert.equal(w.turn!.completed, 1);
  assert.equal(w.turn!.trailingText, false);
});

test("relayed approvals still block recovery, then release without a child tool completion", () => {
  const { w, frame, tool, approval, prompt } = harness();
  prompt();
  tool(child, "pending", 1);
  approval(2);
  assert.deepEqual(w.check(1000), {});
  frame("out", { id: "approval", result: {} }, 1001);
  assert.deepEqual(w.check(1101), { stall: "turn" }, "child launcher cannot manufacture a parent background guard");
});

for (const replay of [false, true]) test(`relayed approval retains Stop deadline (replay ${replay})`, () => {
  const { w, frame, tool, approval, prompt } = harness();
  if (replay) frame("out", { id: 2, method: "session/load", params: { sessionId: "s" } }, 0);
  else prompt();
  tool(child, "pending", 1);
  approval(2);
  assert.notEqual(w.requestStop(3), undefined);
  frame("out", { method: "session/cancel", params: { sessionId: "s" } }, 4);
  if (replay) frame("in", { id: 2, result: {} }, 5);
  else frame("in", { id: 1, result: { stopReason: "cancelled" } }, 5);
  assert.match(w.check(54).failure!, /cancel/i);
  w.dispose();
  frame("out", { id: "approval", result: {} }, 55);
  assert.deepEqual(w.check(1000), {});
});

test("parent invoke_subagent background protection survives relayed completion", () => {
  const { w, frame, tool, approval, prompt } = harness();
  prompt();
  tool("parent", "completed", 1, "invoke_subagent");
  approval(2);
  tool(child, "completed", 3);
  frame("out", { id: "approval", result: {} }, 4);
  assert.deepEqual(w.check(1000), {});
  assert.equal(w.turn!.completed, 1);
});

test("replayed child launchers do not create live background work", () => {
  const { w, frame, tool, prompt } = harness();
  frame("out", { id: 2, method: "session/load", params: { sessionId: "s" } }, 0);
  tool(child, "pending", 1, "invoke_subagent");
  frame("in", { id: 2, result: {} }, 2);
  prompt();
  tool(child, "completed", 3, "invoke_subagent");
  assert.deepEqual(w.check(100), { stall: "turn" });
});
