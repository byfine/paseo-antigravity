import test from "node:test";
import assert from "node:assert/strict";
import type { AcpStreamMessage, AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { NativeToolCards } from "../server/subagent-definitions";
import { Watch } from "../server/watch.ts";
import { BackgroundTasks } from "../server/background-tasks.ts";
import { mapToolCall } from "../server/tool-calls.ts";

function harness(stall = 150) {
  const w = new Watch({ startup: 1_000_000, cancel: 50, quietDiag: 100, stall });
  const frame = (direction: "in" | "out", message: object, at: number) =>
    w.observe(direction, { jsonrpc: "2.0", ...message } as AcpStreamMessage, at);
  const prompt = (at = 0, id = 1) =>
    frame("out", { id, method: "session/prompt", params: { sessionId: "s" } }, at);
  const update = (u: object, at: number, sessionId = "s") =>
    frame("in", { method: "session/update", params: { sessionId, update: u } }, at);
  const tool = (extra: object, at: number, toolCallId = "tool") =>
    update({ sessionUpdate: "tool_call_update", toolCallId, ...extra }, at);
  w.startTurn("turn", 0);
  prompt();
  return { w, frame, prompt, update, tool };
}

for (const extra of [
  { name: "swarm_wait", rawInput: { since: 0 } },
  { title: "swarm_wait", rawInput: { since: 0 } },
  { name: "swarm", rawInput: { action: "add", name: "worker" } },
  { title: "swarm", rawInput: { action: "add", name: "worker" } },
]) {
  test(`swarm async background guard protects active turn and releases cleanly: ${JSON.stringify(extra)}`, () => {
    const { w, tool, frame, prompt } = harness();
    tool({ status: "in_progress", ...extra }, 10);
    tool({ status: "completed" }, 11);
    w.finishTool("s", "tool", 12);
    assert.deepEqual(w.check(10_000), {});
    frame("in", { id: 1, result: { stopReason: "end_turn" } }, 10_001);
    w.endTurn("turn");
    assert.equal(w.canContinue(), false);
    w.startTurn("next", 10_002);
    prompt(10_002, 2);
    tool({ status: "completed", ...extra }, 10_003); // late echo cannot resurrect
    assert.deepEqual(w.check(10_151), {});
    assert.deepEqual(w.check(10_152), { stall: "next" });
  });
}

for (const name of ["post_message", "read_board"]) {
  for (const field of ["name", "title"]) {
    test(`${name} identified by ${field} ignores quoted commands on sparse completion`, () => {
      const { w, tool } = harness();
      tool({ [field]: name, kind: "other", status: "in_progress", rawInput: { text: "hello" } }, 10);
      assert.deepEqual(w.check(200), {});
      tool({ status: "completed", title: "new title", rawOutput: "task id: quoted board text" }, 210);
      assert.deepEqual(w.check(359), {});
      assert.deepEqual(w.check(360), { stall: "turn" });
    });
  }
}

test("board identity is scoped to native session and distinct from direct and wrapped MCP", () => {
  const cards = new NativeToolCards();
  const map = (sessionId: string, update: object) => {
    const result = cards.map({ jsonrpc: "2.0", method: "session/update", params: { sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "same", ...update } } } as AcpStreamMessage);
    return JSON.stringify(result);
  };
  map("first", { title: "read_board" });
  map("direct", { title: "read_board", name: "mcp_paseo_read_board" });
  map("wrapped", { title: "read_board", name: "call_mcp_tool" });
  map("structured", { title: "read_board", mcp: { server: "paseo", tool: "read_board" } });
  const sparse = { title: "changed", rawOutput: "SECRET", status: "failed" };
  assert.doesNotMatch(map("first", sparse), /SECRET/);
  assert.doesNotMatch(map("first", { ...sparse, title: "mcp_paseo_other" }), /SECRET/);
  for (const id of ["other", "direct", "wrapped", "structured"]) assert.match(map(id, sparse), /SECRET/);
  cards.clear();
  assert.match(map("first", sparse), /SECRET/);
});

for (const action of ["status", "models", "title", "kill", "model", undefined, 123]) {
  test(`swarm with non-add action never creates a background guard: ${String(action)}`, () => {
    const b = new BackgroundTasks();
    b.observe("s1", "swarm", { rawInput: action === undefined ? {} : { action } }, "turn");
    assert.deepEqual(b.counts(), { total: 0, turn: 0, transport: 0 });

    const { w, tool } = harness();
    tool({ name: "swarm", status: "completed", rawInput: action === undefined ? {} : { action } }, 10);
    assert.deepEqual(w.check(159), {});
    assert.deepEqual(w.check(160), { stall: "turn" });
  });
}

test("title-only board permissions protect sparse output from command detection", () => {
  for (const title of ["read_board", "post_message"]) {
    const { w, frame, tool } = harness();
    frame("in", { id: "perm", method: "session/request_permission", params: {
      sessionId: "s", toolCall: { toolCallId: "tool", title, kind: "other" },
    } }, 10);
    frame("out", { id: "perm", result: {} }, 20);
    tool({ kind: "other", status: "completed", rawOutput: "task id: quoted" }, 30);
    assert.deepEqual(w.check(180), { stall: "turn" });
  }
});

test("swarm(action:add) in permission frame only and sparse title frames create turn guard", () => {
  const { w, frame } = harness();
  frame("in", {
    id: "perm",
    method: "session/request_permission",
    params: {
      sessionId: "s",
      toolCall: { toolCallId: "perm-swarm", title: "swarm", rawInput: { action: "add", name: "a" } },
    },
  }, 10);
  frame("out", { id: "perm", result: {} }, 20);
  assert.deepEqual(w.check(10_000), {});
});

test("replay excludes swarm_wait, post_message, and swarm(action:add) from creating guards", () => {
  const { w, frame, tool, prompt } = harness();
  frame("in", { id: 1, result: { stopReason: "end_turn" } }, 1);
  w.endTurn("turn");
  frame("out", { id: 2, method: "session/load", params: { sessionId: "s" } }, 10);
  tool({ name: "swarm", status: "completed", rawInput: { action: "add", name: "hist" } }, 11, "h1");
  tool({ name: "swarm_wait", status: "completed", rawInput: { since: 1 } }, 12, "h2");
  tool({ name: "post_message", status: "completed", rawInput: { text: "old" } }, 13, "h3");
  frame("in", { id: 2, result: {} }, 20);
  w.startTurn("live", 21);
  prompt(21, 3);
  assert.deepEqual(w.check(170), {});
  assert.deepEqual(w.check(171), { stall: "live" });
});

test("activity quiet diagnostic allowlists swarm and hides other board tool names", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { w, tool } = harness(100_000);
  tool({ name: "swarm", status: "in_progress", rawInput: { action: "status", secret: "PRIVATE" } }, 1, "t1");
  tool({ name: "post_message", status: "in_progress", rawInput: { text: "PRIVATE" } }, 1, "t2");
  tool({ name: "read_board", status: "in_progress" }, 1, "t3");
  tool({ name: "swarm_wait", status: "in_progress", rawInput: { since: 0 } }, 1, "t4");
  w.check(101);
  const quiet = log.mock.calls.filter(c => c.arguments[0] === "[antigravity:quiet]");
  assert.equal(quiet.length, 1);
  const payload = JSON.parse(quiet[0].arguments[1] as string);
  assert.deepEqual(payload.openToolNames, ["other", "swarm"]);
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE|post_message|read_board|swarm_wait/);
});

const call = (fields: Partial<AcpToolCallSnapshot>): AcpToolCallSnapshot => ({
  id: "t",
  title: "fixture",
  status: "completed",
  input: null,
  output: null,
  locations: [],
  ...fields,
});
const card = (fields: Partial<AcpToolCallSnapshot>) => mapToolCall(call(fields), { sessionId: "s" });

test("swarm tool cards map bounded plain_text bot cards and preserve MCP separation", () => {
  assert.deepEqual(
    card({
      name: "swarm",
      input: {
        action: "add",
        name: "worker-1",
        workspace: "share",
        model: "fast",
        brief: " Implement feature ",
      },
      output: { text: "Spawned", members: [{ name: "worker-1" }] },
    }).detail,
    {
      type: "plain_text",
      icon: "bot",
      label: "Swarm: add worker-1",
      text: "Action: add\nName: worker-1\nMembers: 1",
    },
  );
  assert.deepEqual(card({ name: "swarm", input: { action: "status" } }).detail, {
    type: "plain_text",
    icon: "bot",
    label: "Swarm: status",
    text: "Action: status",
  });
  assert.deepEqual(card({ name: "swarm", input: { name: "alpha" } }).detail, {
    type: "plain_text",
    icon: "bot",
    label: "Swarm: alpha",
    text: "Name: alpha",
  });
  assert.deepEqual(card({ name: "swarm", input: {} }).detail, {
    type: "plain_text",
    icon: "bot",
    label: "Swarm",
  });

  assert.deepEqual(
    card({ name: "post_message", input: { text: " Ready " }, output: "ok" }).detail,
    { type: "plain_text", icon: "bot", label: "Post message" },
  );
  assert.deepEqual(
    card({ name: "read_board", input: { channel: "dev", since: 0 }, output: { content: "[]" } }).detail,
    { type: "plain_text", icon: "bot", label: "Read board", text: "Channel: dev\nSince: 0" },
  );
  assert.deepEqual(
    card({ name: "read_board", input: { since: "5" } }).detail,
    { type: "plain_text", icon: "bot", label: "Read board", text: "Since: 5" },
  );
  assert.deepEqual(
    card({ name: "swarm_wait", input: { since: 3, mentions_only: false }, output: "woke" }).detail,
    { type: "plain_text", icon: "bot", label: "Wait for board", text: "Since: 3\nMentions only: false" },
  );
  assert.deepEqual(
    card({ name: "swarm_wait", input: { since: "7" } }).detail,
    { type: "plain_text", icon: "bot", label: "Wait for board", text: "Since: 7" },
  );

  // Sparse / non-object inputs and MCP collisions.
  for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
    const sparse = card({ name, input: null }).detail;
    assert.ok(sparse?.type === "plain_text" && sparse.icon === "bot");
    const mcp = card({ name: "call_mcp_tool", input: { ServerName: "paseo", ToolName: name, Arguments: { text: "x" } } });
    assert.equal(mcp.name, `paseo.${name}`);
    assert.deepEqual(mcp.detail, { type: "unknown", input: { text: "x" }, output: null });
  }

  assert.deepEqual(card({ title: "read_board", output: [{ text: "private" }] }).detail,
    { type: "plain_text", icon: "bot", label: "Read board", text: "Messages: 1" });
});

test("board cards never echo posts, JSON lists, replies or tokens, even as failed row errors", () => {
  const messages = [{ text: "Private board post", token: "SENSITIVE_TOKEN" }];
  const json = JSON.stringify(messages);
  const outputs: AcpToolCallSnapshot["output"][] = [
    json, messages, { messages }, { members: messages }, { content: json },
    { text: json }, { output: json }, "Private board post: SENSITIVE_TOKEN",
  ];
  for (const name of ["read_board", "swarm_wait", "post_message", "swarm"]) {
    for (const status of ["completed", "failed"] as const) {
      for (const output of outputs) {
        const mapped = card({ name, status, title: json, input: {
          action: json, name: json, channel: json, since: json, brief: json,
          text: "Private board reply: SENSITIVE_TOKEN", workspace: json, model: json,
        }, output });
        assert.ok(mapped.detail?.type === "plain_text");
        assert.ok(!mapped.detail.text?.includes(json));
        assert.doesNotMatch(JSON.stringify(mapped), /Private board|SENSITIVE_TOKEN/);
        assert.equal(mapped.input, null);
        assert.equal(mapped.output, status === "failed" ? "Board operation failed." : null);
      }
    }
  }
  assert.deepEqual(card({ name: "swarm_wait", input: { channel: "dev" }, output: { messages } }).detail,
    { type: "plain_text", icon: "bot", label: "Wait for board", text: "Channel: dev\nMessages: 1" });
});
