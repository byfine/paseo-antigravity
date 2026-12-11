import test from "node:test";
import assert from "node:assert/strict";
import { paseoApproval } from "../scripts/live-mcp-identity.ts";

for (const tool of ["live_direct_large", "live_tool_07", "tool_search"])
  test(`live validation recognizes all supported SDK/agy approval shapes: ${tool}`, () => {
    const args = { text: "ok", toolSummary: "Echo" };
    const expected = { name: `paseo.${tool}`, input: { text: "ok" } };
    assert.deepEqual(paseoApproval(`mcp_paseo_${tool}`, args), expected);
    const wrapper = { ServerName: "paseo", ToolName: tool, Arguments: args };
    assert.deepEqual(paseoApproval("call_mcp_tool", wrapper), expected);
    assert.deepEqual(paseoApproval(`paseo.${tool}`, wrapper), expected);
    assert.deepEqual(paseoApproval(`paseo.${tool}`, args), expected);
  });

test("live validation does not authorize unknown wrappers or conflicting identities", () => {
  for (const [name, input] of [
    ["call_mcp_tool", { ServerName: "other", ToolName: "live_tool_07", Arguments: {} }],
    ["call_mcp_tool", { ServerName: "paseo", ToolName: 7 }],
    ["call_mcp_tool", null],
    ["paseo.live_tool_07", { ServerName: "paseo", ToolName: "other", Arguments: {} }],
    ["mcp_other_live_tool_07", {}],
  ] as const) assert.equal(paseoApproval(name, input), undefined);
  // Bad arguments remain bad, rather than silently turning into approved empty arguments.
  assert.deepEqual(paseoApproval("call_mcp_tool", { ServerName: "paseo", ToolName: "x", Arguments: "bad" }),
    { name: "paseo.x", input: "bad" });
});
