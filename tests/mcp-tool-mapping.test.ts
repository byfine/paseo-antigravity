import test from "node:test";
import assert from "node:assert/strict";
import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { mapToolCall } from "../server/tool-calls.ts";

// Keep the tests type-safe against the minimum SDK, which predates `mcp`.
type McpCall = AcpToolCallSnapshot & { mcp?: { server: string; tool: string } };
const call = (fields: Partial<McpCall>): McpCall => ({
  id: "mcp-call", title: "Run tool", status: "completed",
  input: null, output: null, locations: [], ...fields,
});

test("wrapped MCP calls present the actual tool and arguments without changing the source", () => {
  const source = call({ name: "call_mcp_tool", kind: "execute",
    input: { ServerName: "test_mcp", ToolName: "echo_ping", Arguments: { message: "hello" } },
    output: { content: [{ type: "text", text: "hello" }] },
  });
  const before = structuredClone(source);
  const mapped: McpCall = mapToolCall(source, { sessionId: "s" });
  assert.equal(mapped.name, "test_mcp.echo_ping");
  assert.deepEqual(mapped.mcp, { server: "test_mcp", tool: "echo_ping" });
  assert.deepEqual(mapped.detail, { type: "unknown", input: { message: "hello" }, output: source.output });
  assert.deepEqual(source, before);
  assert.deepEqual(mapped.input, source.input);
});

for (const name of ["mcp_test_mcp_echo_ping", "mcp__test_mcp__echo_ping", "test_mcp.echo_ping"]) {
  test(`qualified MCP name ${name} carries an unambiguous identity`, () => {
    const source = call({ name, input: { message: "hello", toolSummary: "Echo" }, output: "hello" });
    const before = structuredClone(source);
    const mapped: McpCall = mapToolCall(source, { sessionId: "s", mcpServerNames: ["test_mcp", "test_mcp"] });
    assert.equal(mapped.name, "test_mcp.echo_ping");
    assert.deepEqual(mapped.mcp, { server: "test_mcp", tool: "echo_ping" });
    assert.deepEqual(mapped.detail, { type: "unknown", input: { message: "hello" }, output: "hello" });
    assert.deepEqual(source, before);
  });
}

test("an existing SDK identity is authoritative even when the name cannot identify the server", () => {
  const mcp = { server: "sdk_server", tool: "actual_tool" };
  const mapped: McpCall = mapToolCall(call({ name: "mcp_unknown_echo", mcp }), { sessionId: "s" });
  assert.equal(mapped.name, "sdk_server.actual_tool");
  assert.deepEqual(mapped.mcp, mcp);
});

for (const args of [undefined, null, {}, [], "", 0, false]) {
  test(`wrapped MCP arguments preserve ${JSON.stringify(args)}`, () => {
    const mapped: McpCall = mapToolCall(call({ name: "call_mcp_tool",
      input: { ServerName: "native_server", ToolName: "native_tool", ...(args === undefined ? {} : { Arguments: args }) },
    }), { sessionId: "s" });
    assert.deepEqual(mapped.mcp, { server: "native_server", tool: "native_tool" });
    assert.deepEqual(mapped.detail, { type: "unknown", input: args ?? null, output: null });
  });
}

for (const input of [null, {}, { ServerName: "", ToolName: "echo" },
  { ServerName: "server", ToolName: "" }, { ServerName: 42, ToolName: "echo" },
  { ServerName: "server", ToolName: "echo", Arguments: () => "not JSON" }]) {
  test(`unreadable wrapped MCP input is not guessed (${JSON.stringify(input)})`, () => {
    const source = call({ name: "call_mcp_tool", kind: "execute", input: input as McpCall["input"] });
    assert.equal(mapToolCall(source, { sessionId: "s" }), source);
  });
}

for (const [name, servers] of [
  ["mcp_test_mcp_echo_ping", ["test", "test_mcp"]],
  ["mcp_paseo_tool_call", ["paseo_tool"]],
  ["mcp_unknown_echo", []],
  ["mcp_test_mcp_", ["test_mcp"]],
] as const) {
  test(`unreadable qualified name ${name} is not assigned an identity (${servers.join(",")})`, () => {
    const mapped: McpCall = mapToolCall(call({ name }), { sessionId: "s", mcpServerNames: servers });
    assert.equal(mapped.name, name);
    assert.equal(mapped.mcp, undefined);
  });
}

test("Paseo calls in history remain identifiable without a live MCP configuration", () => {
  const mapped: McpCall = mapToolCall(call({ name: "mcp_paseo_kill_agent" }), { sessionId: "s" });
  assert.equal(mapped.name, "paseo.kill_agent");
  assert.deepEqual(mapped.mcp, { server: "paseo", tool: "kill_agent" });
});

test("ordinary native tools are not treated as MCP calls", () => {
  const source = call({ name: "invoke_subagent", input: { task: "hello" } });
  const mapped: McpCall = mapToolCall(source, { sessionId: "s", mcpServerNames: ["test"] });
  assert.equal(mapped.name, source.name);
  assert.equal(mapped.mcp, undefined);
  assert.equal(mapped.detail?.type, "plain_text");
});
