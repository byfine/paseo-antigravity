import readline from "node:readline";
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const update = value => send({ method: "session/update", params: { sessionId: "native", update: value } });
const modes = { currentModeId: "default", availableModes: ["default", "plan", "accept-edits", "auto", "custom"].map(id => ({ id, name: id })) };
const child = "deadbeef-1234-abcd-9876-0123456789ab:tool";
let prompt;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === "session/load") {
    // One pipe write, no quiet gap between anonymous history and live work.
    const u = update => ({ method: "session/update", params: { sessionId: "native", update } });
    const text = text => u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    process.stdout.write([
      text("history"), { id: m.id, result: { modes } }, text("live "), text("reply"),
      u({ sessionUpdate: "tool_call", toolCallId: "live-tool", title: "Live tool", status: "completed" }),
      u({ sessionUpdate: "available_commands_update", availableCommands: [] }),
    ].map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n") + "\n");
    return;
  }
  if (m.method === "session/set_mode") return setTimeout(() => reply({}), 100);
  if (m.method === "session/new") {
    reply({ sessionId: "native", modes });
    return update({ sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") return reply({});
  if (m.method === "session/prompt") {
    const scenario = JSON.parse(m.params.prompt[0].text);
    if (scenario.echo) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(m.params.prompt) } });
      return reply({ stopReason: "end_turn" });
    }
    if (scenario.timer) {
      const rawInput = { DurationSeconds: 1, TimerCondition: "any" };
      update({ sessionUpdate: "tool_call", toolCallId: "timer", title: "Timer", name: "schedule",
        kind: "execute", rawInput, status: "in_progress" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting" } });
      if (scenario.timer === "deferred") reply({ stopReason: "end_turn" });
      setTimeout(() => {
        update({ sessionUpdate: "tool_call_update", toolCallId: "timer", status: "completed", rawOutput: "elapsed" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Timer fired" } });
        update({ sessionUpdate: "usage_update", used: 1, size: 100 });
        if (scenario.timer === "pending") reply({ stopReason: "end_turn" });
      }, rawInput.DurationSeconds * 1000);
      return;
    }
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
