import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

type Fields = Record<string, unknown>;
const record = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;

type Identity = "definition" | "mcp";
const mcpName = (name: unknown) => typeof name === "string" &&
  (name === "call_mcp_tool" || name.startsWith("mcp_") || name.endsWith(".define_subagent"));

/** Do not infer a native definition from an MCP tool's title or business arguments. */
export function definitionIdentity(name: unknown, title: unknown, input: unknown, previous?: Identity): Identity | undefined {
  const fields = record(input);
  if (mcpName(name)) return "mcp";
  if (name) return name === "define_subagent" ? "definition" : undefined;
  if (previous) return previous;
  if (mcpName(title) || (typeof fields?.ServerName === "string" && typeof fields.ToolName === "string")) return "mcp";
  if (title === "define_subagent" || (fields && "SystemPrompt" in fields)) return "definition";
}

export function publicDefinition(input: unknown) {
  const fields = record(input);
  return {
    ...(typeof fields?.Name === "string" ? { Name: fields.Name } : {}),
    ...(typeof fields?.Description === "string" ? { Description: fields.Description } : {}),
  };
}

/** The SDK reads permission input directly from the wire and may copy raw
 * output into errors. Filter before either path, including the first sparse
 * frame. Retain only identity for later updates, never prompts or echoes. */
export class SubagentDefinitions {
  private identities = new Map<string, Identity>();
  clear() { this.identities.clear(); }

  map(frame: AcpStreamMessage): AcpStreamMessage {
    const message = record(frame);
    const permission = message?.method === "session/request_permission";
    if (!permission && message?.method !== "session/update") return frame;
    const params = record(message?.params);
    const field = permission ? "toolCall" : "update";
    const call = record(params?.[field]);
    if (typeof params?.sessionId !== "string" || typeof call?.toolCallId !== "string" ||
        (!permission && call.sessionUpdate !== "tool_call" && call.sessionUpdate !== "tool_call_update")) return frame;
    const key = JSON.stringify([params.sessionId, call.toolCallId]);
    const input = call.rawInput ?? call.args;
    const identity = call.mcp ? "mcp" : definitionIdentity(call.name, call.title, input, this.identities.get(key));
    if (identity) this.identities.set(key, identity);
    else this.identities.delete(key);
    if (identity !== "definition") return frame;

    // Allowlist rather than trying to find every way a failed call can echo
    // its definition (title, content blocks, args, rawOutput, ...).
    const safe = {
      ...(!permission && { sessionUpdate: call.sessionUpdate }),
      toolCallId: call.toolCallId, name: "define_subagent", title: "define_subagent",
      status: call.status, kind: call.kind,
      ...(input != null ? { rawInput: publicDefinition(input) } : permission ? { rawInput: null } : {}),
      rawOutput: null,
    };
    return { ...frame, params: { ...params, [field]: safe } } as AcpStreamMessage;
  }
}
