import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { MetaToolCalls } from "../server/meta-tool-calls.ts";
import { buildCoercionRules, coerceToolArguments, parseCall } from "../server/mcp-tools.ts";

const META = "mcp_paseo_tool_call";
/** A session whose proxy is exposing the meta-tools. */
class Active extends MetaToolCalls {
  restore(frame: AcpStreamMessage) { return this.map(frame, () => true); }
}
const update = (fields: Record<string, unknown>, sessionId = "s") => ({
  jsonrpc: "2.0", method: "session/update",
  params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t", ...fields } },
}) as AcpStreamMessage;
const permission = (toolCall: Record<string, unknown>, options: unknown[]) => ({
  jsonrpc: "2.0", id: "1", method: "session/request_permission",
  params: { sessionId: "s", toolCall: { toolCallId: "t", ...toolCall }, options },
}) as AcpStreamMessage;
const body = (frame: AcpStreamMessage, field: "update" | "toolCall" = "update") =>
  ((frame as { params: Record<string, Record<string, unknown>> }).params[field]);
const wire = (target: unknown, args: unknown = { agentId: "a" }) => ({
  name: META, title: `Run ${META}`, kind: "other", status: "pending",
  rawInput: { name: target, arguments: args, toolSummary: "Stop agent" },
  args: { name: target, arguments: args, toolSummary: "Stop agent" },
});

const rules = buildCoercionRules([{ name: "create_agent", inputSchema: {
  type: "object", properties: { settings: { type: "object" }, initialPrompt: { type: "string" } },
} }]);
const coerce = (name: string, args: Record<string, unknown>) => coerceToolArguments(rules, name, args);

for (const meta of [false, true])
  test(`legacy ${meta ? "meta" : "direct"} approval, update and sparse frames agree with forwarding`, () => {
    const calls = new MetaToolCalls();
    const args = { settings: '{"thinkingOptionId":"high"}', initialPrompt: "{}", toolSummary: "summary" };
    const direct = "mcp_paseo_create_agent";
    const source = meta ? wire("create_agent", JSON.stringify(args)) : { name: direct, rawInput: args, args };
    const options = [{ kind: "allow_once" }, { kind: "allow_always" }];
    const expected = coerce("create_agent", meta
      ? { settings: args.settings, initialPrompt: args.initialPrompt } : args).arguments;
    const before = structuredClone(source);
    for (const frame of [update(source), permission({ rawInput: null, args: {} }, options),
      permission(source, options), update({ sessionUpdate: "tool_call_update", args: {}, status: "completed" })]) {
      const mapped = calls.map(frame, () => true, coerce);
      const approval = "method" in frame && frame.method === "session/request_permission";
      const got = body(mapped, approval ? "toolCall" : "update");
      assert.equal(got.name, direct);
      assert.deepEqual(got.rawInput, expected);
      assert.deepEqual(got.args, expected);
      if (approval) assert.deepEqual((mapped as any).params.options, meta ? options.slice(0, 1) : options);
    }
    assert.deepEqual(source, before);
    const replay = update(source);
    const restored = calls.map(replay, () => true);
    if (meta) assert.equal((body(restored).rawInput as typeof args).settings, args.settings);
    else assert.equal(restored, replay);
    const disabled = permission(source, options);
    assert.equal(calls.map(disabled, () => false), disabled);
    const other = update({ sessionUpdate: "tool_call_update" }, "other");
    assert.equal(calls.map(other, () => true, coerce), other);
  });

test("completed calls evict only retired identities, never a pending sparse approval", () => {
  const calls = new MetaToolCalls();
  const map = (f: AcpStreamMessage) => calls.map(f, () => true, coerce);
  map(update(wire("kill_agent")));
  for (let i = 0; i < 4096; i++)
    map(update({ ...wire("list_agents"), toolCallId: String(i), status: "completed" }));

  const options = ["allow_once", "reject_once", "allow_always", "reject_always"].map(kind => ({ kind }));
  const approval = map(permission({ rawInput: null, args: {} }, options));
  const call = body(approval, "toolCall");
  assert.equal(call.name, "mcp_paseo_kill_agent");
  assert.deepEqual(call.rawInput, { agentId: "a" });
  assert.deepEqual(call.args, call.rawInput);
  assert.deepEqual((approval as any).params.options, options.slice(0, 2));
  assert.equal(calls["retired"].size, 4096);
  assert.equal(calls["active"].size, 1);
  const done = body(map(update({ sessionUpdate: "tool_call_update", status: "completed" })));
  assert.equal(done.name, call.name);
  assert.deepEqual(done.rawInput, call.rawInput);
  assert.equal(calls["active"].size, 0);
  assert.equal(calls["retired"].size, 4096);
  assert.ok([...calls["retired"].values()].every(entry => !("input" in entry)));
  assert.equal(body(map(update({ toolCallId: "0" }))).name, undefined);
  assert.equal(body(map(update({ toolCallId: "1" }))).name, "mcp_paseo_list_agents");
  const late = body(map(update({ sessionUpdate: "tool_call_update" })));
  assert.equal(late.name, call.name);
  assert.equal(late.rawInput, undefined);
  assert.equal(calls["active"].size, 0);
  calls.clear();
  assert.equal(calls["retired"].size, 0);
});

test("4097 pending calls retain their inputs for sparse approvals until cleared", () => {
  const calls = new MetaToolCalls();
  const map = (f: AcpStreamMessage) => calls.map(f, () => true, coerce);
  for (let i = 0; i <= 4096; i++) map(update({ ...wire("kill_agent"), toolCallId: String(i) }));
  assert.equal(calls["active"].size, 4097);
  for (const toolCallId of ["0", "1", "4096"]) {
    const approval = map(permission({ toolCallId }, [{ kind: "allow_always" }]));
    assert.equal(body(approval, "toolCall").name, "mcp_paseo_kill_agent");
    assert.deepEqual(body(approval, "toolCall").rawInput, { agentId: "a" });
    assert.deepEqual((approval as any).params.options, []);
  }
  calls.clear();
  assert.equal(calls["active"].size, 0);
});

test("a sparse approval without coercion keeps input until a terminal update, even if restoration stops", () => {
  const calls = new Active();
  calls.restore(update(wire("kill_agent")));
  const approval = calls.restore(permission({}, [{ kind: "reject_always" }]));
  assert.deepEqual(body(approval, "toolCall").rawInput, { agentId: "a" });
  assert.deepEqual((approval as any).params.options, []);
  const terminal = update({ sessionUpdate: "tool_call_update", status: "cancelled" });
  assert.equal(calls.map(terminal, () => false), terminal);
  assert.equal(calls["active"].size, 0);
  assert.equal(calls["retired"].size, 1);
  assert.equal(body(calls.restore(permission({}, [])), "toolCall").rawInput, undefined);
});

test("full terminal tool_call keeps normalized arguments on the frame only", () => {
  const calls = new MetaToolCalls();
  const map = (f: AcpStreamMessage) => calls.map(f, () => true, coerce);
  const done = body(map(update({ ...wire("kill_agent"), status: "completed" })));
  assert.deepEqual(done.rawInput, { agentId: "a" });
  const late = body(map(update({ sessionUpdate: "tool_call_update" })));
  assert.equal(late.name, done.name);
  assert.equal(late.rawInput, undefined);
});

test("unchanged, ambiguous and non-Paseo legacy calls stay identical", () => {
  const calls = new MetaToolCalls(["paseo", "paseo_create"]);
  const ambiguous = update({ name: "mcp_paseo_create_agent", rawInput: { settings: "{}" } });
  assert.equal(calls.map(ambiguous, () => true, coerce), ambiguous);
  for (const source of [
    update({ name: "mcp_other_create_agent", rawInput: { settings: "{}" } }),
    update({ name: "mcp_paseo_tool_search", rawInput: { settings: "{}" } }),
    update({ name: "mcp_paseo_create_agent", rawInput: { settings: {} } }),
    update({ name: "mcp_paseo_create_agent", rawInput: ["{}"] }),
  ]) assert.equal(new MetaToolCalls().map(source, () => true, coerce), source);
});

test("a proxied call is presented as the real Paseo tool with its own arguments", () => {
  const got = body(new Active().restore(update(wire("kill_agent"))));
  assert.equal(got.name, "mcp_paseo_kill_agent");
  assert.equal(got.title, "Run mcp_paseo_kill_agent");
  // Exactly the arguments the proxy forwards: agy's summary beside them is not one.
  assert.deepEqual(got.rawInput, { agentId: "a" });
  assert.deepEqual(got.args, got.rawInput);
  assert.equal(got.status, "pending");
});

test("the approval frame shows the real tool and loses lasting options", () => {
  const frame = permission(wire("archive_workspace", { workspaceId: "w" }), [
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
    { optionId: "never", name: "Never", kind: "reject_always" },
  ]);
  const got = new Active().restore(frame) as { id: string; params: Record<string, unknown> };
  assert.equal(got.id, "1");
  assert.deepEqual(body(got as AcpStreamMessage, "toolCall").rawInput, { workspaceId: "w" });
  assert.equal(body(got as AcpStreamMessage, "toolCall").name, "mcp_paseo_archive_workspace");
  assert.deepEqual(got.params.options, [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ]);
});

test("an unreadable proxied call stays a meta-tool call and still loses lasting options", () => {
  const calls = new Active();
  for (const [target, args] of [[undefined, {}], [7, {}], ["", {}], ["bad name", {}], ["tool_call", {}],
    ["tool_search", {}], ["kill_agent", "text"], ["kill_agent", [1]], ["a".repeat(129), {}], ["名字", {}]] as const) {
    const frame = update({ ...wire(target, args), toolCallId: `bad-${String(target)}-${JSON.stringify(args)}` });
    assert.deepEqual(calls.restore(frame), frame);
  }
  const got = calls.restore(permission(wire("bad name"), [{ optionId: "a", kind: "allow_always" }, { optionId: "o", kind: "allow_once" }])) as { params: Record<string, unknown> };
  assert.equal(body(got as AcpStreamMessage, "toolCall").name, META);
  assert.deepEqual(got.params.options, [{ optionId: "o", kind: "allow_once" }]);
});

test("later updates without name or rawInput keep the remembered target, per session and call", () => {
  const calls = new Active();
  calls.restore(update(wire("kill_agent")));
  const later = body(calls.restore(update({ sessionUpdate: "tool_call_update", name: META, title: `Run ${META}`, status: "completed", rawOutput: "ok" })));
  assert.equal(later.name, "mcp_paseo_kill_agent");
  assert.equal(later.title, "Run mcp_paseo_kill_agent");
  assert.equal(later.rawInput, undefined);
  assert.equal(later.rawOutput, "ok");
  const unnamed = body(calls.restore(update({ sessionUpdate: "tool_call_update", rawInput: { name: "kill_agent", arguments: { agentId: "b" } } })));
  assert.equal(unnamed.name, "mcp_paseo_kill_agent");
  assert.deepEqual(unnamed.rawInput, { agentId: "b" });
  const nullInput = body(calls.restore(permission({ name: META, rawInput: null }, [])), "toolCall");
  assert.equal(nullInput.name, "mcp_paseo_kill_agent");
  // Another session or call with the same shape is not affected.
  const other = update({ sessionUpdate: "tool_call_update", name: META, status: "completed" }, "other");
  assert.deepEqual(calls.restore(other), other);
  calls.clear();
  const cleared = update({ sessionUpdate: "tool_call_update", name: META, status: "completed" });
  assert.deepEqual(calls.restore(cleared), cleared);
});

test("direct tools, other servers and unrelated frames pass through by reference", () => {
  const calls = new Active();
  const frames = [
    update({ name: "mcp_paseo_kill_agent", rawInput: { agentId: "a" } }),
    update({ name: "mcp_paseo_tool_search", rawInput: { query: "agent" } }),
    update({ name: "mcp_other_tool_call", rawInput: { name: "kill_agent", arguments: {} } }),
    update({ name: "run_command", rawInput: { CommandLine: "ls" } }),
    update({ sessionUpdate: "agent_message_chunk", name: META, content: { type: "text", text: "hi" } }),
    { jsonrpc: "2.0", id: 1, result: { name: META } },
    { jsonrpc: "2.0", method: "session/update", params: { update: wire("kill_agent") } },
    permission({ name: "mcp_paseo_kill_agent", rawInput: {} }, [{ optionId: "a", kind: "allow_always" }]),
  ] as AcpStreamMessage[];
  for (const frame of frames) assert.equal(calls.restore(frame), frame);
});

test("the card shows exactly what the proxy forwards, for every input shape", () => {
  const inputs: unknown[] = [
    { name: "kill_agent", arguments: { agentId: "a" } },
    { name: "  kill_agent\n", arguments: { agentId: "a" }, extra: "ignored" },
    { name: "list_agents" },
    { name: "list_agents", arguments: null },
    // agy reserves toolSummary at both levels: neither is shown, neither is forwarded.
    { name: "summarize", arguments: { text: "t", toolSummary: "inside the arguments" }, toolSummary: "agy's summary" },
    { name: "a.b-c_D9", arguments: { nested: { deep: [1, 2] } } },
    { name: "kill agent", arguments: {} },
    { name: "kill_agent", arguments: "x" },
    { name: "tool_call", arguments: { name: "kill_agent" } },
    { arguments: { agentId: "a" } },
    {},
  ];
  for (const [index, input] of inputs.entries()) {
    const forwarded = parseCall(input);
    const frame = update({ name: META, title: `Run ${META}`, rawInput: input, toolCallId: `c${index}` });
    const shown = body(new Active().restore(frame));
    if ("error" in forwarded) {
      assert.equal(shown.name, META, JSON.stringify(input));
      assert.deepEqual(shown.rawInput, input);
    } else {
      assert.equal(shown.name, `mcp_paseo_${forwarded.name}`, JSON.stringify(input));
      assert.deepEqual(shown.rawInput, forwarded.arguments);
    }
  }
});

test("a session without the proxy is left alone live, and restored only in replay", () => {
  const calls = new MetaToolCalls();
  const live = update(wire("kill_agent"));
  assert.equal(calls.map(live, () => false), live);
  const approval = permission(wire("kill_agent"), [{ optionId: "a", kind: "allow_always" }, { optionId: "o", kind: "allow_once" }]);
  assert.equal(calls.map(approval, () => false), approval);
  // The decision is made per session: only the replaying one is restored.
  const replaying = (sessionId: string) => sessionId === "loading";
  assert.equal(body(calls.map(update(wire("kill_agent"), "loading"), replaying)).name, "mcp_paseo_kill_agent");
  const other = update(wire("kill_agent"), "live");
  assert.equal(calls.map(other, replaying), other);
  // A later nameless update is restored only while the session still qualifies.
  const later = update({ sessionUpdate: "tool_call_update", status: "completed" }, "loading");
  assert.equal(body(calls.map(later, replaying)).name, "mcp_paseo_kill_agent");
  assert.equal(calls.map(later, () => false), later);
});

test("the decision is told whether the frame is an approval, and only for a proxied call", () => {
  const calls = new MetaToolCalls();
  const seen: Array<[string, boolean]> = [];
  // History rows may be restored while an approval that can still be answered is not.
  const historyOnly = (sessionId: string, isPermission: boolean) => {
    seen.push([sessionId, isPermission]);
    return !isPermission;
  };
  assert.equal(body(calls.map(update(wire("kill_agent")), historyOnly)).name, "mcp_paseo_kill_agent");
  const approval = permission(wire("kill_agent"), [
    { optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }]);
  assert.equal(calls.map(approval, historyOnly), approval);
  assert.deepEqual(seen, [["s", false], ["s", true]]);
  seen.length = 0;
  const direct = update({ name: "mcp_paseo_kill_agent", rawInput: {} });
  assert.equal(calls.map(direct, historyOnly), direct);
  assert.deepEqual(seen, []);
});
