/** Tool exposure for the opt-in Paseo MCP lazy proxy. Pure logic, no I/O. */

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
}

// Provisional limits pending real agy comparisons. JSON bytes only approximate the
// eager schema cost; they are not billed tokens.
export const DIRECT_BUDGET_BYTES = 16_000;
// Antigravity truncates large inline MCP results; stay under that so schemas survive.
const SEARCH_RESULT_BYTES = 8_000;
const SEARCH_MAX_RESULTS = 10;
const NAME_INDEX_BYTES = 2_000;

// The character set and length MCP recommends for tool names.
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/u;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
export const isMetaTool = (name: unknown) => name === TOOL_SEARCH || name === TOOL_CALL;

/**
 * Another configured MCP server whose name makes agy's wire name for a meta-tool ambiguous:
 * `mcp_paseo_tool_call` is `paseo` + `tool_call`, but also `paseo_tool` + `call`.
 */
export const ambiguousServer = (names: readonly string[]) =>
  names.find((name) => name !== "paseo" &&
    [TOOL_SEARCH, TOOL_CALL].some((tool) => `paseo_${tool}`.startsWith(`${name}_`)));

export interface Exposure {
  /** What agy lists: the direct tools followed by the two meta-tools. */
  tools: McpTool[];
  direct: string[];
  deferred: number;
  /** Configured names that exist upstream but did not fit the direct budget. */
  overflow: string[];
  /** Upstream tools hidden because the session's meta-tools own their names. */
  shadowed: string[];
}

function nameIndex(names: readonly string[]): string {
  const listed: string[] = [];
  for (const name of names) {
    if (Buffer.byteLength([...listed, name].join(", "), "utf8") > NAME_INDEX_BYTES) break;
    listed.push(name);
  }
  const rest = names.length - listed.length;
  return listed.join(", ") + (rest > 0 ? ` (+${rest} more; search to find them)` : "");
}

function metaTools(deferred: readonly string[]): McpTool[] {
  return [
    {
      name: TOOL_SEARCH,
      title: "Search Paseo tools",
      description:
        "Find Paseo tools that are not listed directly and get their input schemas. " +
        "Search by exact tool name or by keywords for the purpose, then run the tool with tool_call." +
        (deferred.length ? ` Tools reachable this way: ${nameIndex(deferred)}.` : ""),
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Exact tool name or keywords." },
        },
        required: ["query"],
      },
    },
    {
      name: TOOL_CALL,
      title: "Call Paseo tool",
      description:
        "Run a Paseo tool by exact name. Get its input schema from tool_search first, " +
        "then pass the name and an arguments object that matches that schema.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact Paseo tool name." },
          arguments: { type: "object", description: "Arguments object for that tool." },
        },
        required: ["name"],
      },
    },
  ];
}

/**
 * Direct tools are chosen in configured order and listed in upstream order.
 *
 * The proxy only runs for a session whose upstream had no tool named like a meta-tool when
 * it started, so those names are the meta-tools' for the session's life. An upstream tool
 * that takes one later is hidden rather than changing what the name means mid-session.
 */
export function expose(
  all: readonly McpTool[],
  directNames: readonly string[],
  budget = DIRECT_BUDGET_BYTES,
): Exposure {
  const upstream = all.filter((tool) => !isMetaTool(tool.name));
  const byName = new Map(upstream.map((tool) => [tool.name, tool]));
  const chosen = new Set<string>();
  const overflow: string[] = [];
  let used = 0;
  for (const name of directNames) {
    const tool = byName.get(name);
    if (!tool || chosen.has(name)) continue;
    const size = bytes(tool);
    if (used + size > budget) {
      overflow.push(name);
      continue;
    }
    used += size;
    chosen.add(name);
  }
  const direct = upstream.filter((tool) => chosen.has(tool.name));
  const deferred = upstream.filter((tool) => !chosen.has(tool.name)).map((tool) => tool.name);
  return {
    tools: [...direct, ...metaTools(deferred)],
    direct: direct.map((tool) => tool.name),
    deferred: deferred.length,
    overflow,
    shadowed: all.filter((tool) => isMetaTool(tool.name)).map((tool) => tool.name),
  };
}

export interface SearchResult {
  tools: Array<{ name: string; description: string; inputSchema?: unknown }>;
  /** Matches listed without their schema; search for one by exact name to get it. */
  schemaOmitted?: string[];
  /** Tool names to retry with, sent only when nothing matched. */
  available?: string[];
}

/** Searches every upstream tool, including the direct ones agy may have dropped. */
export function searchTools(upstream: readonly McpTool[], query: string): SearchResult {
  const whole = query.trim();
  const terms = whole.toLowerCase().split(/[^a-z0-9_]+/u).filter(Boolean);
  const found = upstream
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const description = (tool.description ?? "").toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (term === name) score += 100;
        else if (name.includes(term)) score += 3;
        else if (description.includes(term)) score += 1;
      }
      // The whole query naming a tool outranks any score: its exact spelling first, then
      // the same name in another case. This also covers names the term split breaks up.
      const exact = whole === tool.name ? 2 : whole.toLowerCase() === name ? 1 : 0;
      return { tool, score, exact };
    })
    .filter((match) => match.exact > 0 || match.score > 0)
    .sort((a, b) => b.exact - a.exact || b.score - a.score)
    .slice(0, SEARCH_MAX_RESULTS);
  if (!found.length) {
    const available: string[] = [];
    for (const tool of upstream) {
      if (bytes({ tools: [], available: [...available, tool.name] }) > SEARCH_RESULT_BYTES) break;
      available.push(tool.name);
    }
    return { tools: [], available };
  }
  // The best match always carries its schema, whatever its size, so an exact-name search
  // can always retrieve one. Later matches give way to the result budget.
  const tools: SearchResult["tools"] = [];
  const schemaOmitted: string[] = [];
  for (const [index, { tool }] of found.entries()) {
    const description = tool.description ?? "";
    const full = { name: tool.name, description, inputSchema: tool.inputSchema };
    if (index === 0 || bytes({ tools: [...tools, full], schemaOmitted }) <= SEARCH_RESULT_BYTES) {
      tools.push(full);
      continue;
    }
    const compact = { name: tool.name, description };
    if (bytes({ tools: [...tools, compact], schemaOmitted: [...schemaOmitted, tool.name] }) > SEARCH_RESULT_BYTES)
      break;
    tools.push(compact);
    schemaOmitted.push(tool.name);
  }
  return schemaOmitted.length ? { tools, schemaOmitted } : { tools };
}

type Args = Record<string, unknown>;

function isObject(value: unknown): value is Args {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const own = (obj: Args, key: string) => Object.hasOwn(obj, key) ? obj[key] : undefined;

// Define a data property even for an own JSON key named "__proto__".
function define(obj: object, key: string, value: unknown) {
  Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true });
}

function parseOnce(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}

export type ParsedCall = { name: string; arguments: Record<string, unknown> } | { error: string };

/**
 * The single reading of a `tool_call` input. The approval card and the proxy both use it,
 * so what is shown for approval is exactly what gets forwarded.
 *
 * agy reserves `toolSummary`: it adds one beside every tool's arguments, never sends it to
 * the tool, and Paseo hides it. The same holds for one inside `arguments`, so a proxied
 * call delivers exactly what a direct call of that tool would.
 */
export function parseCall(input: unknown): ParsedCall {
  const args = isObject(input) ? input : {};
  const rawName = own(args, "name");
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (!name) return { error: "tool_call requires the exact tool name in `name`." };
  if (isMetaTool(name)) return { error: `Cannot run '${name}' through tool_call.` };
  if (!TOOL_NAME.test(name)) return { error: "tool_call cannot run a tool with that name." };
  let target = own(args, "arguments");
  if (target === undefined || target === null) return { name, arguments: {} };
  if (typeof target === "string") {
    const text = target.trim();
    if (text.startsWith("{")) target = parseOnce(text);
  }
  if (!isObject(target)) return { error: "tool_call `arguments` must be a JSON object." };
  const forwarded: Args = {};
  for (const key of Object.keys(target)) {
    if (key !== "toolSummary") define(forwarded, key, target[key]);
  }
  return { name, arguments: forwarded };
}

/** The target must be one of this session's current upstream tools, never a meta-tool. */
export function resolveCall(upstream: readonly McpTool[], input: unknown): ParsedCall {
  const call = parseCall(input);
  if ("error" in call || upstream.some((tool) => tool.name === call.name)) return call;
  return { error: `Unknown Paseo tool '${call.name}'. Use tool_search to find the exact name.` };
}

export interface CoerceResult {
  arguments: Args;
  changed: boolean;
  count: number;
  paths: string[];
}

/** Frozen, exact-name index. The compiled rules are private to the coercers. */
export interface CoercionRules {
  readonly [name: string]: ((args: Args) => CoerceResult) | undefined;
}

// Only three type bits matter: can a string already be valid, and which
// containers could replace it? Other primitive types never trigger a parse.
const STRING = 1, OBJECT = 2, ARRAY = 4, ANY = STRING | OBJECT | ARRAY;
const typeBits = new Map([
  ["string", STRING], ["object", OBJECT], ["array", ARRAY],
  ["null", 0], ["number", 0], ["integer", 0], ["boolean", 0],
]);

interface Rule {
  types: number;
  // Missing means unconstrained; null means competing child schemas. Neither
  // authorizes descent, but only the former is neutral in an intersection.
  object?: { properties: Map<string, Rule | undefined>; additional?: Rule } | null;
  array?: { prefix: (Rule | undefined)[]; items?: Rule } | null;
}

function combine(left: Rule, right: Rule, union: boolean): Rule {
  // For a union, even an unconstrained alternative could accept the original
  // child string. Descend only if the container kind selects a unique branch.
  function children<T>(kind: number, a: T | undefined, b: T | undefined) {
    if (union) {
      if (!(left.types & kind)) return b;
      if (!(right.types & kind)) return a;
      return null;
    }
    return a === undefined ? b : b === undefined ? a : null;
  }
  return {
    types: union ? left.types | right.types : left.types & right.types,
    object: children(OBJECT, left.object, right.object),
    array: children(ARRAY, left.array, right.array),
  };
}

const unsupported = [
  "$id", "$dynamicRef", "$recursiveRef", "not", "if", "then", "else", "dependentSchemas",
  "unevaluatedProperties", "unevaluatedItems", "patternProperties", "const", "enum",
];
const refSiblings = new Set([
  "$ref", "$schema", "$defs", "definitions", "$comment", "title", "description", "default",
  "examples", "deprecated", "readOnly", "writeOnly",
]);
const MAX_SCHEMA_STEPS = 1024;
const overBudget = Symbol("coercion budget exceeded");

/** Compile once per tool, retaining neither the source schema nor its annotations. */
function compile(inputSchema: unknown): Rule | undefined {
  let steps = 0;
  const refs = new Set<unknown>();
  function step() {
    if (++steps > MAX_SCHEMA_STEPS) throw overBudget;
  }

  function reference(schema: Args): Rule | undefined {
    const ref = own(schema, "$ref");
    if (typeof ref !== "string" || !/^#\/(?:\$defs|definitions)\//u.test(ref) || /%|~(?![01])/u.test(ref))
      return;
    for (const key in schema) {
      if (Object.hasOwn(schema, key) && !refSiblings.has(key)) return;
    }
    let target = inputSchema;
    for (const token of ref.slice(2).split("/", MAX_SCHEMA_STEPS + 1)) {
      step();
      const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
      if (Array.isArray(target)) {
        if (!/^(?:0|[1-9][0-9]*)$/u.test(key) || !Object.hasOwn(target, key)) return;
        target = target[Number(key)];
      } else {
        if (!isObject(target) || Object.hasOwn(target, "$id") || !Object.hasOwn(target, key)) return;
        target = target[key];
      }
    }
    if (refs.has(target)) return;
    if (refs.size >= 16) throw overBudget;
    refs.add(target);
    const rule = readRule(target);
    refs.delete(target);
    return rule;
  }

  function readRule(schema: unknown): Rule | undefined {
    step();
    if (!isObject(schema) || unsupported.some((key) => Object.hasOwn(schema, key))) return;
    if (Object.hasOwn(schema, "$ref")) return reference(schema);

    let rule: Rule = { types: ANY };
    if (Object.hasOwn(schema, "type")) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.length || types.length > typeBits.size) return;
      rule.types = 0;
      for (let i = 0; i < types.length; i++) {
        if (!Object.hasOwn(types, i)) return;
        const type = types[i];
        const bit = typeof type === "string" ? typeBits.get(type) : undefined;
        if (bit === undefined) return;
        rule.types |= bit;
      }
    }

    const properties = own(schema, "properties");
    const additional = own(schema, "additionalProperties");
    if (properties !== undefined || additional !== undefined) {
      if (properties !== undefined && !isObject(properties)) return;
      const fields = new Map<string, Rule | undefined>();
      for (const key in properties) {
        // An explicit but unusable property still shadows additionalProperties.
        if (Object.hasOwn(properties, key)) fields.set(key, readRule(properties[key]));
      }
      rule.object = { properties: fields, additional: isObject(additional) ? readRule(additional) : undefined };
    }
    const prefix = own(schema, "prefixItems");
    const items = own(schema, "items");
    if (prefix !== undefined || items !== undefined) {
      if (prefix !== undefined && !Array.isArray(prefix)) return;
      const slots: (Rule | undefined)[] = [];
      for (let i = 0; prefix && i < prefix.length; i++) {
        if (!Object.hasOwn(prefix, i)) return;
        slots.push(readRule(prefix[i]));
      }
      rule.array = { prefix: slots, items: isObject(items) ? readRule(items) : undefined };
    }

    for (const key of ["allOf", "anyOf", "oneOf"]) {
      if (!Object.hasOwn(schema, key)) continue;
      const branches = schema[key];
      if (!Array.isArray(branches) || !branches.length) return;
      const union = key !== "allOf";
      let group: Rule | undefined;
      for (let i = 0; i < branches.length; i++) {
        if (!Object.hasOwn(branches, i)) return;
        const next = readRule(branches[i]);
        if (!next || (union && (next.types & STRING))) return;
        group = group ? combine(group, next, union) : next;
      }
      if (group) rule = combine(rule, group, false);
    }
    return rule;
  }

  try {
    return readRule(inputSchema);
  } catch (error) {
    if (error !== overBudget) throw error;
    return undefined;
  }
}

const unchanged = (args: Args): CoerceResult => ({ arguments: args, changed: false, count: 0, paths: [] });

function applyRule(args: Args, root: Rule | undefined): CoerceResult {
  if (!root?.object || !(root.types & OBJECT) || root.types === ANY) return unchanged(args);
  let nodes = 0, attempts = 0, bytes = 0, count = 0;
  const paths: string[] = [];

  function visit(value: unknown, rule: Rule | undefined, depth: number, path: string): unknown {
    if (++nodes > 2048 || depth > 16) throw overBudget;
    const types = rule?.types ?? ANY;
    if (typeof value === "string" && !(types & STRING) && (types & (OBJECT | ARRAY))) {
      const first = value.trimStart()[0];
      if ((first === "{" && (types & OBJECT)) || (first === "[" && (types & ARRAY))) {
        if (++attempts > 64 || (bytes += Buffer.byteLength(value, "utf8")) > 1024 * 1024) throw overBudget;
        const parsed = parseOnce(value);
        if (isObject(parsed) || Array.isArray(parsed)) {
          value = parsed;
          count++;
          if (paths.length < 16) paths.push(path);
        }
      }
    }

    // Count the complete resulting JSON tree, including untyped subtrees and
    // newly parsed containers. Never publish a partial copy on budget failure.
    const beforeChildren = count;
    if (Array.isArray(value)) {
      const fields = types !== ANY && (types & ARRAY) ? rule?.array : undefined;
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const child = fields && i < fields.prefix.length ? fields.prefix[i] : fields?.items;
        const item = Object.hasOwn(value, i) ? value[i] : undefined;
        define(out, String(i), visit(item, child, depth + 1, `${path}[]`.slice(0, 64)));
      }
      if (count !== beforeChildren) return out;
    } else if (isObject(value)) {
      const fields = types !== ANY && (types & OBJECT) ? rule?.object : undefined;
      const out: Args = {};
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const fixed = fields?.properties.has(key);
        const child = fixed ? fields?.properties.get(key) : fields?.additional;
        const next = `${path ? `${path}.` : ""}${fixed ? key : "*"}`.slice(0, 64);
        define(out, key, visit(value[key], child, depth + 1, next));
      }
      if (count !== beforeChildren) return out;
    }
    return value;
  }

  try {
    const result = visit(args, root, 0, "") as Args;
    return { arguments: result, changed: count > 0, count, paths };
  } catch (error) {
    if (error !== overBudget) throw error;
    return unchanged(args);
  }
}

export function coerceArguments(args: Args, inputSchema: unknown): CoerceResult {
  return applyRule(args, compile(inputSchema));
}

export function buildCoercionRules(tools: readonly McpTool[]): CoercionRules {
  const rules: Record<string, (args: Args) => CoerceResult> = Object.create(null);
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!Object.hasOwn(tool, "name") || isMetaTool(tool.name)) continue;
    if (seen.has(tool.name)) {
      delete rules[tool.name];
      continue;
    }
    seen.add(tool.name);
    const rule = compile(own(tool, "inputSchema"));
    if (rule) define(rules, tool.name, (args: Args) => applyRule(args, rule));
  }
  return Object.freeze(rules);
}

export function coerceToolArguments(rules: CoercionRules, toolName: string, args: Args): CoerceResult {
  const coerce = Object.hasOwn(rules, toolName) ? rules[toolName] : undefined;
  return coerce ? coerce(args) : unchanged(args);
}
