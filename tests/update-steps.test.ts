import test from "node:test";
import assert from "node:assert/strict";
import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { mapToolCallTimeline, mapUpdateStepsTodo } from "../server/tool-calls.ts";
import { vendor } from "../server/vendor.ts";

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
