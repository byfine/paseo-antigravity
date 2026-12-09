import type {
  AcpToolCallSnapshot,
  AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

// Optional on newer hosts; keep the minimum public SDK importable.
type McpCall = AcpToolCallSnapshot & { mcp?: { server: string; tool: string } };
const wrappedMcpInput = z.object({
  ServerName: z.string().min(1),
  ToolName: z.string().min(1),
  Arguments: z.json().optional(),
});
const shellInput = z.object({ CommandLine: z.string() });
const shellOutput = z.object({
  output: z.string().optional(),
  exit_code: z.number().nullable().optional(),
});
const fileRead = z.object({
  Path: z.string().optional(),
  StartLine: z.int().positive().optional(),
  EndLine: z.int().positive().optional(),
});
const fileWrite = z.object({
  Path: z.string(),
  Content: z.string().optional(),
});
const webSearch = z.object({ query: z.string() });
const fileEdit = z.object({
  Path: z.string().optional(),
  Target: z.string().optional(),
  Replacement: z.string().optional(),
}).passthrough();

function outputText(output: AcpToolCallSnapshot["output"]): string | undefined {
  if (typeof output === "string") return output;
  const parsed = z.object({ content: z.string().optional(), text: z.string().optional() })
    .safeParse(output).data;
  return parsed?.content ?? parsed?.text;
}

export const mapToolCall: NonNullable<AcpTransformer["toolCall"]> = (
  call,
  context,
) => {
  if (call.name === "call_mcp_tool") {
    const wrapped = wrappedMcpInput.safeParse(call.input).data;
    if (wrapped) {
      const mcp = { server: wrapped.ServerName, tool: wrapped.ToolName };
      const mapped: McpCall = {
        ...call,
        name: `${mcp.server}.${mcp.tool}`,
        mcp,
        detail: { type: "unknown", input: wrapped.Arguments ?? null, output: call.output },
      };
      return mapped;
    }
  }
  const mcp = (call as McpCall).mcp ?? (call.name
    ? readMcpIdentity(call.name, [...(context.mcpServerNames ?? []), "paseo"])
    : undefined);
  if (mcp || call.name?.startsWith("mcp_")) {
    return mapMcpCall(call, mcp);
  }
  if (call.name === "edit_file") {
    const input = fileEdit.safeParse(call.input).data;
    if (input) {
      // Normalize only the presentation snapshot. Let each SDK prefer native
      // diff blocks; setting detail here would conceal them in 0.17.3.
      return { ...call, input: {
        ...(input.Path !== undefined ? { filePath: input.Path } : {}),
        ...(input.Target !== undefined ? { oldString: input.Target } : {}),
        ...(input.Replacement !== undefined ? { newString: input.Replacement } : {}),
        ...input,
      } };
    }
  }
  const detail = mapNativeDetail(call);
  return detail ? { ...call, detail } : call;
};

function mapNativeDetail(
  call: AcpToolCallSnapshot,
): ProviderToolCallDetail | undefined {
  switch (call.name) {
    case "run_command": {
      const input = shellInput.safeParse(call.input).data;
      if (!input) break;
      const output = shellOutput.safeParse(call.output).data;
      return {
        type: "shell",
        command: input.CommandLine,
        output: typeof call.output === "string" ? call.output : output?.output,
        exitCode: output?.exit_code,
      };
    }
    case "write_file": {
      const input = fileWrite.safeParse(call.input).data;
      if (input)
        return { type: "write", filePath: input.Path, content: input.Content };
      break;
    }
    case "search_web": {
      const input = webSearch.safeParse(call.input).data;
      if (input)
        return { type: "search", toolName: "web_search", query: input.query,
          content: outputText(call.output) };
      break;
    }
  }
  if (call.kind !== "read") return undefined;
  const input = fileRead.safeParse(call.input).data;
  const filePath = call.locations[0] ?? input?.Path;
  if (!filePath) return undefined;
  const { StartLine: offset, EndLine: end } = input ?? {};
  return {
    type: "read",
    filePath,
    content: outputText(call.output),
    offset,
    limit:
      offset !== undefined && end !== undefined && end >= offset
        ? end - offset + 1
        : undefined,
  };
}

// Match the public SDK's parser without importing its newer-only export.
// Only a known server can split a qualified name; ambiguous matches stay unread.
function readMcpIdentity(name: string, serverNames: readonly string[]): McpCall["mcp"] {
  const matches = [...new Set(serverNames)].flatMap(server => {
    const prefix = [`mcp__${server}__`, `mcp_${server}_`, `${server}.`].find(
      candidate => name.startsWith(candidate) && name.length > candidate.length,
    );
    return prefix ? [{ server, tool: name.slice(prefix.length) }] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function mapMcpCall(call: AcpToolCallSnapshot, mcp: McpCall["mcp"]): McpCall {
  let input = call.input;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    input = args;
  }
  return {
    ...call,
    name: mcp ? `${mcp.server}.${mcp.tool}` : call.name,
    ...(mcp ? { mcp } : {}),
    detail: { type: "unknown", input, output: call.output },
  };
}
