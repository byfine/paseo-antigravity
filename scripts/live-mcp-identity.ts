/** Normalize only known Paseo approval shapes; unknown tools remain unapproved. */
export function paseoApproval(name: string, input: unknown): { name: string; input: unknown } | undefined {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  const wrapper = record(input);
  if (name === "call_mcp_tool" || name.startsWith("paseo.")) {
    if (wrapper?.ServerName === "paseo" && typeof wrapper.ToolName === "string") {
      const canonical = `paseo.${wrapper.ToolName}`;
      // New SDK names and their wrapper must agree; never approve conflicting identities.
      if (name !== "call_mcp_tool" && name !== canonical) return undefined;
      name = canonical;
      input = wrapper.Arguments ?? {};
    } else if (name === "call_mcp_tool") return undefined;
  } else if (name.startsWith("mcp_paseo_")) name = "paseo." + name.slice("mcp_paseo_".length);
  else return undefined;
  const args = record(input);
  if (args) {
    const { toolSummary: _summary, ...rest } = args;
    input = rest;
  }
  return { name, input };
}
