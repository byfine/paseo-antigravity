import readline from "node:readline";
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const update = value => send({ method: "session/update", params: { sessionId: "native", update: value } });
const modes = { currentModeId: "default", availableModes: ["default", "plan", "accept-edits", "auto", "custom"].map(id => ({ id, name: id })) };
const child = "deadbeef-1234-abcd-9876-0123456789ab:tool";
let prompt;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === "session/new" || m.method === "session/load") {
    reply({ sessionId: "native", modes });
    return update({ sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") return reply({});
  if (m.method === "session/prompt") {
    const scenario = JSON.parse(m.params.prompt[0].text);
    if (scenario.relay) {
      prompt = m.id;
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent " } });
      update({ sessionUpdate: "tool_call", toolCallId: child, name: "read_file", title: "Child read",
        status: "pending", rawInput: { Path: "/child" } });
      return send({ id: "approve", method: "session/request_permission", params: { sessionId: "native",
        toolCall: { toolCallId: child, name: "read_file", title: "Child read", status: "pending", rawInput: { Path: "/child" } },
        options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    }
    if (scenario.text) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: scenario.text } });
    if (scenario.following === "thought")
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Still thinking" } });
    reply({ stopReason: scenario.stopReason ?? "end_turn" });
    return;
  }
  if (m.id === "approve" && !m.method) {
    // No terminal child tool update: the relayed approval must not defer the parent turn.
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } });
    send({ id: prompt, result: { stopReason: "end_turn" } });
  }
});
