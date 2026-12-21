import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";
import { mapToolCall } from "../server/tool-calls.ts";

const fixture = String.raw`
const send = m => console.log(JSON.stringify({jsonrpc:"2.0", ...m}));
const update = update => send({method:"session/update", params:{sessionId:"native", update}});
const input = {Name:"Reviewer", Description:"Review changes", SystemPrompt:"PRIVATE_DEFINITION"};
const echo = JSON.stringify(input);
let pending, approved;
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const m = JSON.parse(line), reply = result => send({id:m.id, result});
  if (m.method === "initialize") return reply({protocolVersion:1, agentCapabilities:{}});
  if (m.method === "session/new") {
    reply({sessionId:"native"});
    return update({sessionUpdate:"available_commands_update", availableCommands:[]});
  }
  if (m.method === "session/close") return reply({});
  if (m.id === "approve" && !m.method) {
    update({sessionUpdate:"tool_call_update", toolCallId:approved, status:"failed",
      rawOutput:echo, content:[{type:"content", content:{type:"text", text:echo}}]});
    return send({id:pending, result:{stopReason:"end_turn"}});
  }
  if (m.method !== "session/prompt") return;
  const toolCallId = m.params.prompt[0].text;
  const call = {toolCallId, status:"pending", rawInput:input};
  if (toolCallId === "board") {
    for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
      for (const status of ["completed", "failed", "canceled"]) {
        const id = name + "-" + status;
        update({sessionUpdate:"tool_call", toolCallId:id, title:name, status:"in_progress",
          rawInput:{action:"add", brief:echo, text:echo}, rawOutput:echo});
        update({sessionUpdate:"tool_call_update", toolCallId:id, title:echo,
          status:status === "canceled" ? "in_progress" : status,
          rawOutput:echo, content:[{type:"content", content:{type:"text", text:echo}}]});
      }
    }
    return reply({stopReason:"cancelled"});
  }
  if (toolCallId === "permission-board") {
    pending = m.id;
    approved = toolCallId;
    return send({id:"approve", method:"session/request_permission", params:{sessionId:"native",
      toolCall:{...call, title:"post_message", rawInput:{channel:"team", text:echo}, rawOutput:echo},
      options:[{optionId:"yes", name:"Allow", kind:"allow_once"}]}});
  }
  if (toolCallId.startsWith("permission")) {
    pending = m.id;
    approved = toolCallId;
    return send({id:"approve", method:"session/request_permission", params:{sessionId:"native",
      toolCall:{...call, ...(toolCallId === "permission" ? {name:"define_subagent", title:echo}
        : {title:"define_subagent"})},
      options:[{optionId:"yes", name:"Allow", kind:"allow_once"}]}});
  }
  if (toolCallId === "title") {
    update({...call, sessionUpdate:"tool_call", title:"define_subagent", status:"failed", rawOutput:echo});
  } else if (toolCallId === "sparse") {
    update({...call, sessionUpdate:"tool_call_update"});
    update({toolCallId, sessionUpdate:"tool_call_update", name:"define_subagent", status:"in_progress"});
    update({toolCallId, sessionUpdate:"tool_call_update", status:"failed", rawOutput:echo});
  } else if (toolCallId === "mcp") {
    update({sessionUpdate:"tool_call", toolCallId:"direct", title:"define_subagent",
      name:"mcp_paseo_define_subagent", status:"pending"});
    update({sessionUpdate:"tool_call_update", toolCallId:"direct", status:"completed", rawInput:input, rawOutput:echo});
    update({sessionUpdate:"tool_call", toolCallId:"wrapped", title:"define_subagent", name:"call_mcp_tool",
      rawInput:{ServerName:"paseo", ToolName:"define_subagent", Arguments:input}, status:"completed", rawOutput:echo});
  }
  reply({stopReason:"end_turn"});
});`;

for (const action of ["permission", "permission-title", "title", "sparse", "mcp", "board", "permission-board"])
test(`native tool privacy across all SDK events: ${action}`, {timeout: 10000}, async t => {
  const c = await provider({checkVersion: async () => "1.6.0"}).connect({
    versions: [1], capabilities: ["prompt.message", "permission"],
    launch: {command: process.execPath, args: ["-e", fixture], env: {}},
  });
  t.after(() => c.close());
  const events: ProviderEvent[] = [];
  c.onEvent(e => events.push(e));
  const wait = async (predicate: (event: ProviderEvent) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const event = events.find(predicate);
      if (event) return event;
      await sleep(10);
    }
    assert.fail("Missing event: " + events.map(e => e.type).join(", "));
  };
  await c.send({type:"session.open", requestId:"open", sessionId:"s", history:"skip",
    config:{cwd:tmpdir(), env:{}, settings:{}, mcpServers:{}, persist:true}});
  await wait(e => e.type === "session.ready");
  await c.send({type:"session.prompt", sessionId:"s", prompt:{clientMessageId:"test", delivery:"auto",
    input:{type:"message", content:[{type:"text", text:action}]}}});
  if (action.startsWith("permission")) {
    const approval = await wait(e => e.type === "session.permission");
    assert.ok(approval.type === "session.permission");
    await c.send({type:"session.permission", sessionId:"s", permissionId:approval.request.id,
      response:{behavior:"allow", selectedActionId:"yes"}});
  }
  await wait(e => e.type === "session.turn" && e.state === (action === "board" ? "canceled" : "completed"));
  const items = events.flatMap(e => e.type === "timeline.item" && e.item.type === "tool_call" ? [e.item] : []);
  if (action === "mcp") {
    const completed = items.filter(item => item.status === "completed");
    assert.equal(completed.length, 2);
    for (const item of completed) {
      assert.equal(item.name, "paseo.define_subagent");
      assert.equal(item.detail.type, "unknown");
      assert.match(JSON.stringify(item.detail), /PRIVATE_DEFINITION/);
    }
    return;
  }
  for (const event of events)
    assert.ok(!/SystemPrompt|PRIVATE_DEFINITION/.test(JSON.stringify(event)), "definition leaked in " + event.type);
  if (action === "board") {
    for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
      for (const status of ["running", "completed", "failed", "canceled"]) {
        assert.ok(items.some(item => item.name === name && item.status === status), name + ":" + status);
      }
    }
    return;
  }
  if (action === "permission-board") {
    const approval = events.find(e => e.type === "session.permission");
    assert.deepEqual(approval?.request.input, {channel:"team"});
    assert.equal(items.at(-1)?.status, "failed");
    return;
  }
  if (action.startsWith("permission")) {
    const approval = events.find(e => e.type === "session.permission");
    assert.deepEqual(approval?.request.input, {Name:"Reviewer", Description:"Review changes"});
  }
  if (action === "sparse") assert.equal(items[0].status, "running");
  assert.equal(items.at(-1)?.status, "failed");
  if (!action.startsWith("permission")) for (const item of items) {
    assert.deepEqual(item.detail, {type:"plain_text", icon:"bot", label:"Reviewer", text:"Review changes"});
  }
});

test("card fallback protects title-only and anonymous definitions but not MCP-shaped arguments", () => {
  const input = {Name:"Reviewer", Description:"Review changes", SystemPrompt:"PRIVATE_DEFINITION"};
  const call = {id:"one", title:"define_subagent", input, output:"PRIVATE_DEFINITION", status:"failed" as const, locations:[]};
  for (const title of ["define_subagent", "Tool call"]) {
    const mapped = mapToolCall({...call, title}, {sessionId:"s"});
    assert.doesNotMatch(JSON.stringify(mapped), /PRIVATE_DEFINITION|SystemPrompt/);
    assert.equal(mapped.detail?.type, "plain_text");
  }
  const wrapped = {...call, input:{...input, ServerName:"paseo", ToolName:"define_subagent"}};
  assert.equal(mapToolCall(wrapped, {sessionId:"s"}), wrapped);
});
