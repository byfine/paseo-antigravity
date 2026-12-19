import readline from "node:readline";

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = update => send({ method: "session/update", params: { sessionId: "native", update } });
const text = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const plan = () => update({ sessionUpdate: "plan",
  entries: [{ content: "Native step", status: "pending", priority: "medium" }] });
const input = { steps: [{ title: "Work", status: "in_progress" }, { title: "Work", status: "done" }] };
const start = (toolCallId, lateName = false) => {
  update({ sessionUpdate: "tool_call", toolCallId, title: "Update steps",
    ...(!lateName && { name: "update_steps" }), status: "pending" });
  update({ sessionUpdate: "tool_call_update", toolCallId, name: "update_steps", status: "in_progress" });
};
const complete = (toolCallId, rawInput = input, status = "completed") =>
  update({ sessionUpdate: "tool_call_update", toolCallId, rawInput, status });
const mixed = id => {
  plan();
  start(id);
  // The SDK merges the input from a sparse non-terminal update.
  update({ sessionUpdate: "tool_call_update", toolCallId: id, rawInput: input });
  update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
  start(id + "-clear");
  complete(id + "-clear", { steps: [] });
};

let pending, recovering = false;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === "session/new" || m.method === "session/load") {
    if (m.method === "session/load") mixed("history");
    reply(m.method === "session/load" ? {} : { sessionId: "native" });
    return update({ sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") return reply({});
  if (m.method === "session/cancel" && pending !== undefined) {
    send({ id: pending, result: { stopReason: "cancelled" } });
    pending = undefined;
    return;
  }
  if (m.method !== "session/prompt") return;
  const action = m.params.prompt[0].text;
  const end = () => reply({ stopReason: "end_turn" });
  if (recovering) {
    recovering = false;
    start("continuation");
    plan(); // unrelated timeline event while the provisional tool is hidden
    setTimeout(() => { complete("continuation"); end(); }, 250);
    return;
  }
  if (action === "silent") {
    recovering = true;
    pending = m.id;
    return;
  }
  if (action === "native-plan") { plan(); return end(); }
  if (action === "mixed") { mixed("live"); return end(); }
  if (action === "text" || action === "other-tool") text("Reply");
  if (action === "other-tool" || action === "follow-up") {
    update({ sessionUpdate: "tool_call", toolCallId: action + "-read", name: "read_file",
      title: "Read", kind: "read", rawInput: { Path: "/fixture" }, status: "completed" });
    if (action === "follow-up") text("Reply");
  }
  start(action, action === "late-name");
  if (action.startsWith("hold")) {
    text("Waiting");
    pending = m.id;
    return;
  }
  if (action !== "unfinished") {
    complete(action, action === "malformed" ? { steps: [null] } : input,
      action === "failed" ? "failed" : "completed");
  }
  end();
});
