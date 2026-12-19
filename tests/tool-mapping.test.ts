import test from "node:test";
import assert from "node:assert/strict";
import { mapToolCall } from "../server/tool-calls.ts";
import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
const call = (fields: Partial<AcpToolCallSnapshot>): AcpToolCallSnapshot => ({
  id:"t",title:"fixture",status:"completed",input:null,output:null,locations:[],...fields,
});
const agentNames = ["invoke_subagent", "send_message", "manage_subagents", "define_subagent"];
const card = (fields: Partial<AcpToolCallSnapshot>) => mapToolCall(call(fields), { sessionId: "s" });
test("subagent cards present only named fields and readable output", () => {
  assert.deepEqual(card({ name: "invoke_subagent", input: {
    TypeName: "worker", Role: " Reviewer ", Model: "fast", Workspace: "/repo", Prompt: " Check code ",
  }, output: { text: "Done" } }).detail, {
    type: "plain_text", icon: "bot", label: "Reviewer (fast)",
    text: "Role: Reviewer\nType: worker\nModel: fast\nWorkspace: /repo\n\nCheck code\n\nDone",
  });
  assert.deepEqual(card({ name: "send_message", input: { Recipient: "Alex", Message: "Hello" } }).detail,
    { type: "plain_text", icon: "bot", label: "To Alex", text: "Hello" });
  assert.deepEqual(card({ name: "manage_subagents", input: { Action: "wait", ConversationIds: ["a", " ", " b "] },
    output: "Ready" }).detail, { type: "plain_text", icon: "bot", label: "wait (2)",
    text: "Action: wait\nConversation IDs: a, b\n\nReady" });
  const source = call({ name: "define_subagent", input: {
    Name: "Reviewer", Description: "Checks code", SystemPrompt: "PRIVATE_SYSTEM",
  }, status: "failed", output: { text: "PRIVATE_SYSTEM" } });
  const before = structuredClone(source);
  const mapped = card(source);
  assert.deepEqual(mapped.detail, { type: "plain_text", icon: "bot", label: "Reviewer", text: "Checks code" });
  assert.doesNotMatch(JSON.stringify(mapped), /SystemPrompt|PRIVATE_SYSTEM/);
  assert.deepEqual(source, before);
});

for (const name of agentNames) {
  test(`${name} sparse input is safe, including a definition with only a system prompt`, () => {
    const inputs: AcpToolCallSnapshot["input"][] = [null, {}, { SystemPrompt: "PRIVATE", Name: 1, Role: false, Message: " " }];
    for (const input of inputs) {
      const detail = card({ name, input }).detail;
      assert.ok(detail?.type === "plain_text");
      assert.equal(detail.icon, "bot");
      assert.doesNotMatch(JSON.stringify(detail), /PRIVATE|SystemPrompt|undefined/);
    }
  });
  test(`${name} never intercepts an MCP call`, () => {
    const args = { Message: "MCP" };
    for (const source of [
      call({ name: "call_mcp_tool", input: { ServerName: "paseo", ToolName: name, Arguments: args } }),
      call({ name: "mcp_paseo_" + name, input: args }),
      { ...call({ name, input: args }), mcp: { server: "paseo", tool: name } },
    ]) {
      const mapped = card(source);
      assert.equal(mapped.name, "paseo." + name);
      assert.deepEqual(mapped.detail, { type: "unknown", input: args, output: null });
    }
  });
}

test("subagent labels, message bodies and failed tool output are bounded without splitting emoji", () => {
  const large = "😀".repeat(50000) + "PRIVATE_TAIL";
  for (const name of agentNames) {
    const result = card({ name, input: { Name: large, Description: large, Recipient: large, Message: large,
      Role: large, Prompt: large, Action: "list" }, output: { output: large }, status: "failed" });
    const detail = result.detail;
    assert.ok(detail?.type === "plain_text");
    assert.ok(detail.label && detail.label.length <= 120);
    assert.ok(detail.text && detail.text.length <= 4096 && detail.text.endsWith("…"));
    assert.doesNotMatch(JSON.stringify([detail, result.output]), /PRIVATE_TAIL|\\ud83d/i);
    assert.ok(result.output === null || typeof result.output === "string" && result.output.length <= 4096);
  }
});

const outputs: AcpToolCallSnapshot["output"][] = ["", "中".repeat(500000), {content:"native"}, {text:"native"}, null, {unexpected:"not text"}];
for (const output of outputs) {
  test(`read/search content preserves explicit result shape ${typeof output}`,()=>{
    const content = typeof output === "string" ? output : output && typeof output === "object" && ("content" in output || "text" in output) ? "native" : undefined;
    for (const name of ["read_file","search_web"]) {
      const mapped = mapToolCall(call({name,kind:name === "read_file" ? "read" : "search",
        input:name === "read_file" ? {Path:"/tmp/file",StartLine:2,EndLine:5} : {query:"test"},output}),{sessionId:"s"});
      const detail = mapped.detail;
      assert.ok(detail?.type === "read" || detail?.type === "search");
      assert.equal(detail.content,content);
      if(detail.type === "read") { assert.equal(detail.offset,2); assert.equal(detail.limit,4); }
    }
  });
}
for (const replacement of ["", " \n"]) {
  test(`edit mapping preserves original input and whitespace (${JSON.stringify(replacement)})`,()=>{
    const source = call({name:"edit_file",kind:"edit",status:"failed",input:{Path:"/tmp/file",Target:" \n",Replacement:replacement}});
    const before = structuredClone(source);
    const mapped = mapToolCall(source,{sessionId:"s"});
    assert.deepEqual(source,before);
    assert.equal(mapped.detail,undefined);
    assert.deepEqual(mapped.input,{Path:"/tmp/file",Target:" \n",Replacement:replacement,
      filePath:"/tmp/file",oldString:" \n",newString:replacement});
  });
}
