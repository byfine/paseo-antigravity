import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { McpProxy } from "./mcp-proxy";
import { parseCall, TOOL_CALL, TOOL_SEARCH } from "./mcp-tools";

const MAX_REMEMBERED_CALLS = 4_096;
const WIRE_PREFIX = "mcp_paseo_";
const META_CALL = WIRE_PREFIX + TOOL_CALL;
const WRAPPER = "call_mcp_tool";

type Args = Record<string, unknown>;
const record = (value: unknown): Args | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Args) : undefined;

interface Remembered {
  wireName: string;
  tool: string;
  target?: string;
  input?: Args;
}

/**
 * Restore proxy calls before the watch and SDK see them. History can still show
 * real tool names with the proxy off, but only live frames get a session coercer.
 * A sparse approval or update can omit both the name and the input.
 */
export class MetaToolCalls {
  private calls = new Map<string, Remembered>();
  constructor(private readonly servers: readonly string[] = []) {}
  clear() { this.calls.clear(); }

  map(
    frame: AcpStreamMessage,
    restore: (sessionId: string, permission: boolean) => boolean,
    coerce?: McpProxy["coerce"],
  ): AcpStreamMessage {
    const message = record(frame);
    const params = record(message?.params);
    if (!message || !params || typeof params.sessionId !== "string") return frame;
    const permission = message.method === "session/request_permission";
    if (!permission && message.method !== "session/update") return frame;
    const field = permission ? "toolCall" : "update";
    const call = record(params[field]);
    if (!call || typeof call.toolCallId !== "string") return frame;
    if (!permission && !["tool_call", "tool_call_update"].includes(String(call.sessionUpdate)))
      return frame;

    // Never reuse a normalized live input in replay, or vice versa.
    const key = JSON.stringify([params.sessionId, call.toolCallId, !!coerce]);
    const previous = this.calls.get(key);
    const terminal = !permission &&
      (call.status === "completed" || call.status === "failed" || call.status === "cancelled");
    // This frame can still restore from previous; later sparse rows only need identity.
    if (terminal && previous?.input) {
      const { wireName, tool, target } = previous;
      this.calls.set(key, { wireName, tool, target });
    }
    const wireName = call.name === undefined ? previous?.wireName : call.name;
    const input = record(call.rawInput);
    const wrapped = wireName === WRAPPER;
    // Transport normalizes omitted approval input to null. A newly supplied
    // malformed or unrelated input must never inherit a former target.
    let saved = call.rawInput == null && previous?.wireName === wireName ? previous : undefined;
    if (!saved && previous) this.calls.delete(key);
    if (typeof wireName !== "string") return frame;
    const tool = wrapped
      ? saved?.tool ?? (input?.ServerName === "paseo" ? input.ToolName : undefined)
      : wireName.startsWith(WIRE_PREFIX) ? wireName.slice(WIRE_PREFIX.length) : undefined;
    if (typeof tool !== "string" || !tool || tool === TOOL_SEARCH) return frame;
    const meta = tool === TOOL_CALL;
    if (!meta && !coerce) return frame;
    if (!restore(params.sessionId, permission)) return frame;

    if (!saved) {
      saved = { wireName, tool };
      if (meta) {
        const parsed = parseCall(wrapped ? input?.Arguments : input);
        if (!("error" in parsed)) {
          saved.target = parsed.name;
          const args = coerce ? coerce(parsed.name, parsed.arguments).arguments : parsed.arguments;
          saved.input = wrapped ? { ServerName: "paseo", ToolName: parsed.name, Arguments: args } : args;
        }
      } else {
        // E.g. mcp_paseo_create_agent could also be paseo_create's `agent`.
        if (!wrapped && this.servers.some(server => server !== "paseo" && wireName.startsWith(`mcp_${server}_`)))
          return frame;
        const args = wrapped ? record(input?.Arguments) : input;
        if (!args || !coerce) return frame;
        const result = coerce(tool, args);
        if (!result.changed) return frame;
        saved.input = wrapped ? { ...input, Arguments: result.arguments } : result.arguments;
      }
      // Even a malformed meta-call must keep sparse approvals from regaining
      // lasting grants. Legacy history and terminal rows only need the target.
      this.calls.set(key, terminal || (!wrapped && !coerce) ? { wireName, tool, target: saved.target } : saved);
      if (this.calls.size > MAX_REMEMBERED_CALLS) this.calls.delete(this.calls.keys().next().value!);
    }

    const next: Args = { ...call };
    if (saved.target !== undefined) {
      const target = saved.target;
      next.name = wrapped ? WRAPPER : WIRE_PREFIX + target;
      if (typeof call.title === "string") next.title = wrapped
        ? call.title.replace(/\btool_call\b/g, () => target)
        : call.title.replaceAll(META_CALL, WIRE_PREFIX + target);
    }
    if (saved.input) {
      if (!meta) next.name = wireName;
      next.rawInput = saved.input;
      if (call.args !== undefined) next.args = saved.input;
    }
    // A lasting grant or denial on the meta-tool would cover every tool behind it.
    const options = meta && permission && Array.isArray(params.options)
      ? { options: params.options.filter((option) =>
          ["allow_once", "reject_once"].includes(String(record(option)?.kind))) }
      : {};
    return { ...message, params: { ...params, [field]: next, ...options } } as AcpStreamMessage;
  }
}
