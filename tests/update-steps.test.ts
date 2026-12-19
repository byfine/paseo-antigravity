import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage, AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { mapToolCallTimeline, mapUpdateStepsTodo } from "../server/tool-calls.ts";
import { vendor } from "../server/vendor.ts";
import { Watch } from "../server/watch.ts";

function wire(t: test.TestContext) {
  t.mock.method(console, "log", () => {});
  const w = new Watch({ startup: 2000, cancel: 50, stall: 100 });
  const frame = (direction: "in" | "out", frame: object, at: number) =>
    w.observe(direction, { jsonrpc: "2.0", ...frame } as AcpStreamMessage, at);
  const start = (sessionId: string, id: number) => {
    w.startTurn(String(id), 0);
    frame("out", { method: "session/prompt", id, params: { sessionId } }, 0);
  };
  const tool = (sessionId: string, id: string, name = "update_steps") =>
    frame("in", { method: "session/update", params: { sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: id, name, status: "in_progress" } } }, 1);
  const end = (sessionId: string, id: number, cancel: boolean) => {
    if (cancel) frame("out", { method: "session/cancel", params: { sessionId } }, 2);
    frame("in", { id, result: { stopReason: cancel ? "cancelled" : "end_turn" } }, 3);
    w.endTurn(String(id), cancel ? "canceled" : "completed");
  };
  return { w, start, tool, end };
}

for (const cancel of [false, true])
test(`settlement retires only the hidden call in its own native session (cancel=${cancel})`, t => {
  const { w, start, tool, end } = wire(t);
  start("first", 1);
  tool("first", "shared");
  // No hook call, as on 0.17.3. Keep this ordinary tool across turns.
  end("first", 1, false);
  start("second", 2);
  tool("second", "shared");
  tool("second", "visible", "run_command");
  w.toolTimeline("shared", "hidden");
  assert.deepEqual(w.turnProgress("2"), { resumed: false, progress: false });
  end("second", 2, cancel);
  assert.equal(w.canContinue(), false);
  if (cancel) assert.match(w.check(52).failure!, /cancel request/, "the real command still needs its terminal");
  w.finishTool("visible", 53);
  assert.deepEqual(w.check(104), {}, "hidden Stop target must not time out");
  assert.equal(w.canContinue(), false, "the other native session still owns its identically named tool");
  w.finishTool("shared", 105);
  assert.equal(w.canContinue(), true);
});

for (const decision of ["ordinary", "hidden", "no-hook"] as const)
test(`incomplete step with ${decision} presentation at Stop settlement`, t => {
  const { w, start, tool, end } = wire(t);
  start("s", 1);
  tool("s", "step");
  if (decision !== "no-hook") w.toolTimeline("step", "hidden");
  if (decision === "ordinary") w.toolTimeline("step", "ordinary");
  assert.equal(w.canContinue(), false);
  end("s", 1, true);
  if (decision === "hidden") {
    assert.equal(w.canContinue(), true);
    start("s", 2);
    tool("s", "step"); // A late echo of the retired ID must not block the next turn.
    assert.deepEqual(w.check(100), { stall: "2" });
  } else {
    assert.match(w.check(52).failure!, /cancel request/);
    w.finishTool("step", 53);
    assert.equal(w.canContinue(), true);
  }
});

const context = { sessionId: "s" };
const call: AcpToolCallSnapshot = {
  id: "step", name: "update_steps", title: "Update", status: "completed",
  input: { steps: [] }, output: null, locations: [],
};

test("update_steps normalizes states and keys duplicates by trimmed title and occurrence", () => {
  const titles = [" A ", "A#2", "A", "B", "C", "D", "  "];
  const steps = ["pending", "in_progress", "done", "completed", "skipped", "failed", "done"]
    .map((status, i) => ({ title: titles[i], status }));
  const todo = mapUpdateStepsTodo({ steps });
  assert.deepEqual(todo, { type: "todo", id: "acp-plan", items: [
    { id: '["A",1]', text: "A", status: "pending", completed: false },
    { id: '["A#2",1]', text: "A#2", status: "in_progress", completed: false },
    { id: '["A",2]', text: "A", status: "completed", completed: true },
    { id: '["B",1]', text: "B", status: "completed", completed: true },
    { id: '["C",1]', text: "C (skipped)", status: "completed", completed: true },
    { id: '["D",1]', text: "D (failed)", status: "pending", completed: false },
  ] });
  const reordered = mapUpdateStepsTodo({ steps: [{ title: "D", status: "done" }, ...steps.slice(0, 3)] });
  assert.deepEqual(reordered?.items.map(item => item.id), [todo.items[5].id, ...todo.items.slice(0, 3).map(item => item.id)]);
});

test("suppress provisional rows, explicitly clear empty plans, fall back on invalid completions", () => {
  for (const status of ["pending", "in_progress"] as const)
    assert.deepEqual(vendor.toolCallTimeline({ ...call, status, input: null }, context), { items: [] });
  assert.deepEqual(mapToolCallTimeline(call), { items: [{ type: "todo", id: "acp-plan", items: [] }] });
  assert.equal(mapToolCallTimeline({ ...call, status: "failed" }), undefined);
  const invalid: AcpToolCallSnapshot["input"][] = [null, {}, { steps: null }, { steps: "bad" },
    { steps: [{ title: 3, status: "done" }] }, { steps: [{ title: "a", status: "pending" }, { title: "b", status: "unknown" }] }];
  for (const input of invalid) {
    assert.equal(mapUpdateStepsTodo(input), null);
    assert.equal(mapToolCallTimeline({ ...call, input }), undefined);
  }
  for (const name of [undefined, "run_command", "mcp_paseo_update_steps", "paseo.update_steps"]) {
    assert.equal(mapToolCallTimeline({ ...call, name, status: "pending" }), undefined);
    assert.equal(mapToolCallTimeline({ ...call, name }), undefined);
  }
  const wrapped = vendor.toolCall!({ ...call, name: "call_mcp_tool",
    input: { ServerName: "paseo", ToolName: "update_steps", Arguments: call.input } }, context);
  assert.equal(vendor.toolCallTimeline(wrapped, context), undefined);
});
