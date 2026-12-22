import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { MetaToolCalls } from "../server/meta-tool-calls.ts";
import { buildCoercionRules, coerceToolArguments, parseCall } from "../server/mcp-tools.ts";
import { mapToolCall } from "../server/tool-calls.ts";

const options = ["allow_always", "allow_once", "reject_always", "reject_once"].map(kind => ({ optionId: kind, kind }));
const wire = (Arguments: unknown) => ({ name: "call_mcp_tool", title: "Run tool_call", kind: "execute",
  rawInput: { ServerName: "paseo", ToolName: "tool_call", Arguments } });
const frame = (call: object, permission = false, sessionId = "s", toolCallId = "t") => ({
  jsonrpc: "2.0", ...(permission ? { id: "approval" } : {}),
  method: permission ? "session/request_permission" : "session/update",
  params: { sessionId, ...(permission ? { options, toolCall: { toolCallId, ...call } }
    : { update: { sessionUpdate: "tool_call_update", toolCallId, ...call } }) },
}) as AcpStreamMessage;
const body = (frame: AcpStreamMessage) => (frame as { params: { update?: Record<string, any>; toolCall?: Record<string, any> } }).params;
const target = { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" }, toolSummary: "outer" };

const rules = buildCoercionRules([{ name: "create_agent", inputSchema: {
  type: "object", properties: { settings: { type: "object", properties: { features: { type: "object" } } } },
} }]);
const coerce = (name: string, args: Record<string, unknown>) => coerceToolArguments(rules, name, args);

for (const meta of [false, true])
  test(`wrapped ${meta ? "meta" : "direct"} sparse and full approvals match the live call but not replay`, () => {
    const calls = new MetaToolCalls();
    const args = { settings: JSON.stringify({ features: '{"fast_mode":true}' }) };
    const direct = { ServerName: "paseo", ToolName: "create_agent", Arguments: args };
    const rawInput = meta ? wire({ name: "create_agent", arguments: JSON.stringify(args) }).rawInput : direct;
    const source = { name: "call_mcp_tool", rawInput, args: rawInput };
    const before = structuredClone(source);
    const expected = { ...direct, Arguments: coerce("create_agent", args).arguments };
    for (const permission of [false, true]) {
      for (const input of [source, { rawInput: null, args: {} }, { name: "call_mcp_tool", args: {} }]) {
        const mapped = calls.map(frame(input, permission), () => true, coerce);
        const call = body(mapped).toolCall ?? body(mapped).update!;
        assert.equal(call.name, "call_mcp_tool");
        assert.deepEqual(call.rawInput, expected);
        assert.deepEqual(call.args, expected);
        if (permission) assert.deepEqual((mapped as any).params.options,
          meta ? options.filter(o => o.kind.endsWith("_once")) : options);
      }
    }
    assert.deepEqual(source, before);
    const sparse = frame({ rawInput: null });
    assert.equal(calls.map(sparse, () => true), sparse, "history cannot inherit a normalized live input");
    const replay = frame(source);
    const restored = calls.map(replay, () => true);
    if (meta) assert.deepEqual(body(restored).update!.rawInput, direct);
    else assert.equal(restored, replay);
    assert.equal(calls.map(replay, () => false), replay);
  });

test("wrapped direct coercion never substitutes stale arguments for a new bad or unrelated input", () => {
  const direct = { ServerName: "paseo", ToolName: "create_agent", Arguments: { settings: "{}" } };
  for (const rawInput of [{ ...direct, ServerName: "other" }, { ...direct, ToolName: "tool_search" },
    { ...direct, Arguments: [] }, { ...direct, Arguments: { settings: {} } }, "bad"]) {
    const calls = new MetaToolCalls();
    calls.map(frame({ name: "call_mcp_tool", rawInput: direct }), () => true, coerce);
    const next = frame({ name: "call_mcp_tool", rawInput }, true);
    assert.equal(calls.map(next, () => true, coerce), next);
    const sparse = frame({ rawInput: null }, true);
    assert.equal(calls.map(sparse, () => true, coerce), sparse);
  }
});

test("native lazy + proxy unwraps to exactly the forwarded tool, input, and downstream MCP detail", () => {
  const calls = new MetaToolCalls();
  const source = frame({ ...wire(target), args: wire(target).rawInput, status: "pending" }, true);
  const before = structuredClone(source);
  const mapped = calls.map(source, () => true);
  const call = body(mapped).toolCall!;
  assert.equal(call.name, "call_mcp_tool");
  assert.equal(call.title, "Run kill_agent");
  assert.deepEqual(call.rawInput, { ServerName: "paseo", ToolName: "kill_agent", Arguments: { agentId: "a" } });
  assert.deepEqual(call.args, call.rawInput);
  assert.deepEqual((mapped as any).params.options.map((o: any) => o.kind), ["allow_once", "reject_once"]);
  const downstream = mapToolCall({ id: "t", name: call.name, title: call.title, input: call.rawInput,
    output: null, locations: [], status: "pending" }, { sessionId: "s" });
  assert.equal(downstream.name, "paseo.kill_agent");
  assert.deepEqual((downstream as { mcp?: unknown }).mcp, { server: "paseo", tool: "kill_agent" });
  assert.deepEqual(downstream.detail, { type: "unknown", input: { agentId: "a" }, output: null });
  assert.deepEqual(source, before);
});

for (const status of ["completed", "failed", "cancelled"]) {
  test(`wrapped ${status} maps from live or replay input, then releases it`, () => {
    for (const normalize of [coerce, undefined]) {
      const calls = new MetaToolCalls();
      const map = (call: object, approval = false) => body(calls.map(frame(call, approval), () => true, normalize));
      const first = map(wire(target)).update!;
      assert.deepEqual(map({ status }, true).toolCall!.rawInput, first.rawInput);
      const last = map({ status, args: {} }).update!;
      assert.deepEqual(last.rawInput, first.rawInput);
      assert.deepEqual(last.args, first.rawInput);
      assert.equal(calls["active"].size, 0);
      assert.equal("input" in [...calls["retired"].values()][0], false);
      const late = map({ title: "Run tool_call" }).update!;
      assert.equal(late.title, "Run kill_agent");
      assert.equal(late.rawInput, undefined);
    }
  });
}

test("sparse updates and approvals remember wrapper shape and input only within that session/call", () => {
  for (const sparse of [{ status: "completed" }, { name: "call_mcp_tool", rawOutput: "ok" },
    { ...wire(target), name: undefined }]) {
    for (const permission of [false, true]) {
      const calls = new MetaToolCalls();
      calls.map(frame(wire(target)), () => true);
      const mapped = body(calls.map(frame(sparse, permission), () => true));
      const call = mapped.toolCall ?? mapped.update!;
      assert.equal(call.name, "call_mcp_tool");
      assert.equal(call.rawInput.ToolName, "kill_agent");
      assert.deepEqual(call.rawInput.Arguments, { agentId: "a" });
    }
  }
  const calls = new MetaToolCalls();
  calls.map(frame(wire(target)), () => true);
  for (const source of [frame({}, false, "other"), frame({}, false, "s", "other")])
    assert.equal(calls.map(source, () => true), source);
  calls.clear();
  const sparse = frame({ name: "call_mcp_tool" });
  assert.equal(calls.map(sparse, () => true), sparse);
});

for (const valid of [true, false])
  for (const permission of [true, false])
    for (const name of ["call_mcp_tool", undefined])
      test(`null sparse ${permission ? "approval" : "update"} after ${valid ? "valid" : "malformed"} wrapper (name ${name})`, () => {
        const calls = new MetaToolCalls();
        const source = frame({ name, rawInput: null, title: "Run tool_call", status: "pending" }, permission);
        const before = structuredClone(source);
        // Null alone cannot establish a wrapper identity.
        assert.equal(calls.map(source, () => true), source);
        calls.map(frame(wire(valid ? target : { name: "kill_agent", arguments: "bad" })), () => true);
        // A remembered wrapper never bypasses the session restoration gate.
        assert.equal(calls.map(source, () => false), source);
        const mapped = calls.map(source, () => true);
        const call = body(mapped).toolCall ?? body(mapped).update!;
        if (valid) {
          assert.equal(call.name, "call_mcp_tool");
          assert.equal(call.title, "Run kill_agent");
          assert.deepEqual(call.rawInput,
            { ServerName: "paseo", ToolName: "kill_agent", Arguments: { agentId: "a" } });
        } else {
          assert.deepEqual(call, body(source).toolCall ?? body(source).update,
            "remember the wrapper shape, not a guessed target");
        }
        if (permission) {
          const params = (mapped as { params: { options: typeof options } }).params;
          assert.deepEqual(params.options.map(option => option.kind), ["allow_once", "reject_once"]);
        }
        assert.deepEqual(source, before);
      });

for (const rawInput of ["bad", []])
  test(`non-object input is not a sparse wrapper: ${JSON.stringify(rawInput)}`, () => {
    for (const valid of [true, false]) {
      const calls = new MetaToolCalls();
      calls.map(frame(wire(valid ? target : {})), () => true);
      for (const permission of [true, false])
        for (const name of ["call_mcp_tool", undefined]) {
          const source = frame({ name, rawInput }, permission);
          assert.equal(calls.map(source, () => true), source);
        }
    }
  });

for (const input of [null, "bad", [], {}, { name: "tool_call" }, { name: "bad name" },
  { name: "kill_agent", arguments: "bad" }, target, { name: "list_agents" },
  { name: "list_agents", arguments: null }])
  test(`wrapped parsing agrees with proxy parseCall: ${JSON.stringify(input)}`, () => {
    const calls = new MetaToolCalls();
    // Bad input must not inherit the previously remembered target.
    calls.map(frame(wire(target)), () => true);
    const mapped = calls.map(frame(wire(input), true), () => true);
    const parsed = parseCall(input), call = body(mapped).toolCall!;
    assert.deepEqual((mapped as any).params.options.map((o: any) => o.kind), ["allow_once", "reject_once"]);
    if ("error" in parsed) {
      assert.deepEqual(call.rawInput, wire(input).rawInput);
      const later = calls.map(frame({}, true), () => true);
      assert.equal(body(later).toolCall!.rawInput, undefined);
      assert.deepEqual((later as any).params.options.map((o: any) => o.kind), ["allow_once", "reject_once"]);
    } else assert.deepEqual(call.rawInput, { ServerName: "paseo", ToolName: parsed.name, Arguments: parsed.arguments });
  });

test("other servers, other tools, unrelated titles, and disabled restoration stay untouched", () => {
  const calls = new MetaToolCalls();
  calls.map(frame(wire(target)), () => true);
  for (const source of [
    frame({ name: "call_mcp_tool", rawInput: { ServerName: "other", ToolName: "tool_call", Arguments: target } }),
    frame({ name: "call_mcp_tool", rawInput: { ServerName: "paseo", ToolName: "other", Arguments: target } }),
    frame({ name: "read_file" }),
  ]) assert.equal(calls.map(source, () => true), source);
  for (const permission of [false, true]) {
    const source = frame(wire(target), permission);
    assert.equal(calls.map(source, () => false), source);
    const sparse = frame({}, permission);
    assert.equal(calls.map(sparse, () => false), sparse);
  }
  const source = frame({ ...wire(target), title: "Run call_mcp_tool for toolbox_tool_call" });
  assert.equal(body(calls.map(source, () => true)).update!.title, "Run call_mcp_tool for toolbox_tool_call");
});
