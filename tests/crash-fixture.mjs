import readline from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("1.6.1");
  process.exit(0);
}
const { SCENARIO: scenario = "normal", TRACE } = process.env;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = update => send({ method: "session/update", params: { sessionId: "native", update } });
const text = (text, messageId) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
const permission = () => send({ id: "permission", method: "session/request_permission", params: { sessionId: "native",
  toolCall: { toolCallId: "call", title: "run_command", name: "run_command", rawInput: { command: "PRIVATE_COMMAND" } },
  options: [{ kind: "allow_once", optionId: "yes", name: "Allow" }] } });
const job = (sessionUpdate, status) => update({ sessionUpdate, title: "run_command", name: "run_command",
  kind: "execute", toolCallId: "restored-job", status });
const crash = () => { process.exitCode = 1; process.stdin.destroy(); };
let loaded = false, active;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  const prompt = m.params?.prompt?.[0]?.text;
  if (m.method !== "initialize") appendFileSync(TRACE, JSON.stringify({ method: m.method, prompt,
    mode: m.params?.modeId, native: m.params?.sessionId, proxy: m.params?.mcpServers?.[0]?.url, id: m.id }) + "\n");
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === "session/new" || m.method === "session/load") {
    loaded = m.method === "session/load";
    if (loaded && scenario === "hang") return;
    if (loaded && scenario === "load-error") return send({ id: m.id, error: { code: -32000, message: "PRIVATE_ERROR" } });
    if (loaded && scenario === "live") text("PRIVATE_HISTORY");
    if (loaded && scenario === "resume-tool") job("tool_call", "pending");
    reply({ ...(!loaded ? { sessionId: "native" } : {}), modes: { currentModeId: "default",
      availableModes: ["default", "plan", ...(scenario === "collision" ? ["full-access"] : [])]
        .map(id => ({ id, name: id })) }, configOptions: scenario === "legacy-toggle" && !loaded
        ? [{ id: "auto_accept", name: "Legacy", type: "boolean", currentValue: true }] : [] });
    if (loaded && scenario === "resume-tool") job("tool_call_update", "in_progress");
    if (loaded && scenario.startsWith("idle-approval") &&
        readFileSync(TRACE, "utf8").match(/session\/load/g)?.length === 1) permission();
    update({ sessionUpdate: "available_commands_update", availableCommands: [] });
    if (loaded && scenario === "live") text("live after load");
    if (loaded && scenario === "permission") permission();
    if (loaded && scenario === "question") send({ id: "question", method: "elicitation/create", params: {
      sessionId: "native", mode: "form", message: "Answer", requestedSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } } });
    if (scenario === "idle") setTimeout(crash, 120);
    return;
  }
  if (m.method === "session/set_mode" && m.params.modeId === "plan" && scenario === "config-hang") return;
  if (m.method === "session/close" || m.method === "session/set_mode") return reply({});
  if (m.id === "question" && m.result?.action === "decline") return text("declined during load");
  if (m.id === "permission" || m.id === "question") {
    if (loaded && scenario === "idle-approval-done" && m.result?.outcome?.optionId === "yes")
      update({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed" });
    if (loaded) text("answered");
    else if (m.result?.outcome?.optionId === "yes") crash();
    return;
  }
  if (m.id === "question-live") {
    text("answered");
    return send({ id: active, result: { stopReason: "end_turn" } });
  }
  if (m.method === "session/cancel") {
    if (scenario === "sse-cancel") return crash();
    return send({ id: active, result: { stopReason: "cancelled" } });
  }
  if (m.method !== "session/prompt") return;
  if (scenario === "steer" && active) {
    send({ id: active, result: { stopReason: "end_turn" } });
    return crash();
  }
  active = m.id;
  if (prompt === "ask") return send({ id: "question-live", method: "elicitation/create", params: {
    sessionId: "native", mode: "form", message: "Answer", requestedSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } } });
  if (loaded && prompt === "defer") {
    job("tool_call", "in_progress");
    return reply({ stopReason: "end_turn" });
  }
  if (loaded && prompt === "deferred-steer") return text("steer pending");
  if (scenario === "sse-reject-steer" && !loaded) {
    if (prompt === "reject-steer") {
      send({ id: m.id, error: { code: -32000, message: "rejected" } });
      return setTimeout(crash, 30);
    }
    if (prompt.startsWith("[System")) text("sse active");
    return;
  }
  if (scenario === "collision" && !loaded)
    update({ sessionUpdate: "current_mode_update", currentModeId: "full-access" });
  if (prompt === "manual" || (loaded && scenario !== "repeat" && !prompt.startsWith("PRIVATE"))) {
    text("same");
    text("native message", "native-message");
    return reply({ stopReason: "end_turn" });
  }
  if (scenario === "sse-cancel" || (scenario === "sse-continue" && !prompt.startsWith("[System"))) return;
  if (scenario === "approved" || scenario === "pending") return permission();
  if (scenario === "turn-only") return send({ id: active, error: { code: -32000, message: "logical failure" } });
  text("same");
  if (scenario === "steer") return;
  if (scenario === "background" || scenario === "tool") update({ sessionUpdate: "tool_call", title: "run_command",
    name: "run_command", kind: "execute", toolCallId: "job", rawInput: { IsDaemon: scenario === "background" }, status: "in_progress" });
  if (scenario === "ended") reply({ stopReason: "end_turn" });
  if (scenario === "pending-form") return;
  crash();
});
