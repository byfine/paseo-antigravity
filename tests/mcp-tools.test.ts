import test from "node:test";
import assert from "node:assert/strict";
import {
  ambiguousServer, buildCoercionRules, coerceArguments, coerceToolArguments, expose, parseCall,
  resolveCall, searchTools, TOOL_CALL, TOOL_SEARCH, type CoerceResult, type McpTool,
} from "../server/mcp-tools.ts";

const tool = (name: string, description = `${name} description`, padding = 0): McpTool => ({
  name, description,
  inputSchema: { type: "object", properties: { value: { type: "string", description: "x".repeat(padding) } } },
});
const upstream = [tool("list_agents"), tool("create_agent"), tool("kill_agent"), tool("rename_workspace")];

test("direct tools keep upstream order and the rest sit behind two meta-tools", () => {
  const got = expose(upstream, ["rename_workspace", "missing_tool", "create_agent", "create_agent"]);
  assert.deepEqual(got.tools.map((t) => t.name), ["create_agent", "rename_workspace", TOOL_SEARCH, TOOL_CALL]);
  assert.deepEqual(got.direct, ["create_agent", "rename_workspace"]);
  assert.equal(got.deferred, 2);
  assert.deepEqual(got.overflow, []);
  assert.deepEqual(got.shadowed, []);
  assert.deepEqual(got.tools[0], upstream[1]);
  assert.match(String(got.tools[2].description), /list_agents, kill_agent/);
});

test("names beyond the direct budget are deferred and reported, in configured order", () => {
  const big = [tool("a", "a", 600), tool("b", "b", 600), tool("c", "c", 10)];
  const got = expose(big, ["a", "b", "c"], 900);
  assert.deepEqual(got.direct, ["a", "c"]);
  assert.deepEqual(got.overflow, ["b"]);
  assert.equal(got.deferred, 1);
});

test("an upstream tool named like a meta-tool is hidden behind the meta-tool of that name", () => {
  const list = [...upstream, tool(TOOL_CALL), tool(TOOL_SEARCH)];
  const got = expose(list, ["create_agent", TOOL_CALL]);
  assert.deepEqual(got.shadowed, [TOOL_CALL, TOOL_SEARCH]);
  assert.deepEqual(got.tools.map((t) => t.name), ["create_agent", TOOL_SEARCH, TOOL_CALL]);
  // The two listed are the proxy's own, not the upstream's, and are not offered as targets.
  assert.notDeepEqual(got.tools[2], list[4]);
  assert.equal(got.deferred, 3);
  assert.ok(!String(got.tools[1].description).includes(`${TOOL_CALL},`));
});

test("the deferred name index is bounded", () => {
  const many = Array.from({ length: 400 }, (_, i) => tool(`tool_number_${i}`));
  const description = String(expose(many, []).tools.find((t) => t.name === TOOL_SEARCH)!.description);
  assert.ok(Buffer.byteLength(description) < 2_600);
  assert.match(description, /\(\+\d+ more; search to find them\)/);
});

test("search ranks an exact name first and returns schemas for every upstream tool", () => {
  const got = searchTools(upstream, "agent kill_agent");
  assert.equal(got.tools[0].name, "kill_agent");
  assert.deepEqual(got.tools[0].inputSchema, upstream[2].inputSchema);
  assert.deepEqual(new Set(got.tools.map((t) => t.name)), new Set(["kill_agent", "list_agents", "create_agent"]));
  assert.equal(got.available, undefined);
});

test("search stays inside the result budget by dropping later schemas, then later results", () => {
  const large = Array.from({ length: 10 }, (_, i) => tool(`agent_${i}`, "agent tool", 3_000));
  const got = searchTools(large, "agent");
  assert.ok(Buffer.byteLength(JSON.stringify(got)) <= 8_000);
  assert.ok(got.tools[0].inputSchema !== undefined);
  // Every match listed without a schema is named, so the model knows to ask for it.
  assert.deepEqual(got.schemaOmitted, got.tools.filter((t) => t.inputSchema === undefined).map((t) => t.name));
  assert.ok(got.schemaOmitted!.length > 0);
  assert.equal(searchTools(upstream, "agent").schemaOmitted, undefined);
});

test("the best match always carries its schema, so an exact name can always fetch one", () => {
  const huge = [tool("agent_huge", "short", 20_000), tool("agent_small")];
  const byName = searchTools(huge, "agent_huge");
  assert.equal(byName.tools[0].name, "agent_huge");
  assert.deepEqual(byName.tools[0].inputSchema, huge[0].inputSchema);
  // A schema that was left out of a broad search is reachable by its exact name.
  const many = Array.from({ length: 6 }, (_, i) => tool(`agent_${i}`, "agent tool", 3_000));
  const broad = searchTools(many, "agent");
  for (const name of broad.schemaOmitted!)
    assert.deepEqual(searchTools(many, name).tools[0], { name, description: "agent tool", inputSchema: many.find((t) => t.name === name)!.inputSchema });
  // Names the term split would break still match as a whole query.
  const dotted = [tool("fs.read-file"), tool("fs"), tool("read")];
  assert.equal(searchTools(dotted, " FS.Read-File ").tools[0].name, "fs.read-file");
});

test("a search with no match lists the names to retry with", () => {
  assert.deepEqual(searchTools(upstream, "zzz"), { tools: [], available: upstream.map((t) => t.name) });
  assert.deepEqual(searchTools(upstream, "  ").tools, []);
});

test("tool_call resolves only current upstream tools and never a meta-tool", () => {
  assert.deepEqual(resolveCall(upstream, { name: " kill_agent ", arguments: { agentId: "a" } }),
    { name: "kill_agent", arguments: { agentId: "a" } });
  assert.deepEqual(resolveCall(upstream, { name: "list_agents" }), { name: "list_agents", arguments: {} });
  for (const input of [undefined, null, [], "kill_agent", {}, { name: 1 }, { name: "" }, { name: "delete_everything" },
    { name: TOOL_CALL, arguments: { name: "kill_agent" } }, { name: TOOL_SEARCH },
    { name: "kill_agent", arguments: "x" }, { name: "kill_agent", arguments: [1] }])
    assert.ok("error" in resolveCall(upstream, input), JSON.stringify(input));
});

test("tool_call input has one reading, shared by the approval card and the proxy", () => {
  assert.deepEqual(parseCall({ name: " kill_agent ", arguments: { a: 1 }, toolSummary: "x", extra: 2 }),
    { name: "kill_agent", arguments: { a: 1 } });
  assert.deepEqual(parseCall({ name: "a.b-c_D9", arguments: null }), { name: "a.b-c_D9", arguments: {} });
  for (const input of [undefined, null, [], "x", {}, { name: 1 }, { name: " " }, { name: "kill agent" },
    { name: "kill/agent" }, { name: "名字" }, { name: "a".repeat(129) }, { name: TOOL_CALL }, { name: TOOL_SEARCH },
    { name: "kill_agent", arguments: "x" }, { name: "kill_agent", arguments: [1] }, { name: "kill_agent", arguments: 7 }])
    assert.ok("error" in parseCall(input), JSON.stringify(input));
  // resolveCall adds only the membership check.
  assert.deepEqual(resolveCall(upstream, { name: "kill_agent" }), parseCall({ name: "kill_agent" }));
  assert.ok("error" in resolveCall(upstream, { name: "not_listed" }));
  assert.ok(!("error" in parseCall({ name: "not_listed" })));
});

test("a server name that shares agy's wire names with the meta-tools is detected", () => {
  assert.equal(ambiguousServer(["paseo", "figma", "paseo_other", "paseo_tools", "tool"]), undefined);
  assert.equal(ambiguousServer(["paseo", "paseo_tool"]), "paseo_tool");
  assert.equal(ambiguousServer(["paseo_tool"]), "paseo_tool");
  assert.equal(ambiguousServer([]), undefined);
});

test("toolSummary is reserved by agy and never forwarded, and exact spelling wins a search", () => {
  assert.deepEqual(parseCall({ name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" }, toolSummary: "outer" }),
    { name: "kill_agent", arguments: { agentId: "a" } });
  // Two tools that differ only in case: each exact name fetches its own schema.
  const cased = [tool("Foo", "upper", 9_000), tool("foo", "lower", 9_000)];
  for (const name of ["Foo", "foo"]) {
    const [first] = searchTools(cased, name).tools;
    assert.equal(first.name, name);
    assert.deepEqual(first.inputSchema, cased.find((t) => t.name === name)!.inputSchema);
  }
  // No amount of term matches on another tool outranks the tool the whole query names.
  const repeated = Array.from({ length: 21 }, () => "a").join("-");
  const rivals = [tool("a", "short", 9_000), tool(repeated, "long", 9_000)];
  assert.equal(searchTools(rivals, repeated).tools[0].name, repeated);
  assert.deepEqual(searchTools(rivals, repeated).tools[0].inputSchema, rivals[1].inputSchema);
  assert.equal(searchTools(rivals, "a").tools[0].name, "a");
});

test("tool_call accepts just one JSON object layer and removes only its own toolSummary", () => {
  const name = "create_agent";
  const nested = { settings: { toolSummary: "keep" } };
  const target = Object.freeze({ ...nested, toolSummary: "remove" });
  for (const input of [target, ` \t${JSON.stringify(target)}\n`]) {
    assert.deepEqual(parseCall({ name: ` ${name} `, arguments: input }), { name, arguments: nested });
  }
  for (const input of [null, undefined, "{}", "  {}  "])
    assert.deepEqual(parseCall({ name, arguments: input }), { name, arguments: {} });
  for (const input of ["", "x", '"x"', "[]", "null", "true", "123", JSON.stringify("{}"), "{", "{}{}"])
    assert.deepEqual(parseCall({ name, arguments: input }), { error: "tool_call `arguments` must be a JSON object." });
  for (const invalidName of [TOOL_CALL, TOOL_SEARCH, "bad name"])
    assert.ok("error" in parseCall({ name: invalidName, arguments: "{}" }));
  assert.equal(target.toolSummary, "remove");
});

const object = { type: "object" };
const array = { type: "array" };
const string = { type: "string" };
const fields = (properties: Record<string, unknown>) => ({ type: "object", properties });

// Relevant fragments of Paseo's draft 2020-12 schemas, without annotations.
const labels = { ...object, additionalProperties: string, propertyNames: string };
const createAgent = {
  ...fields({
    title: { ...string, minLength: 1, maxLength: 60 }, provider: string, initialPrompt: { ...string, minLength: 1 },
    settings: {
      ...fields({
        features: { ...object, additionalProperties: {}, propertyNames: string },
        modeId: string, systemPrompt: string, thinkingOptionId: string,
      }),
      additionalProperties: false,
    },
    labels,
  }),
  additionalProperties: {}, required: ["title", "provider", "initialPrompt"],
};
const paseo = buildCoercionRules([
  { name: "create_agent", inputSchema: createAgent },
  { name: "list_agents", inputSchema: fields({
    statuses: { ...array, items: { ...string, enum: ["initializing", "idle", "running", "error", "closed"] } }, labels,
  }) },
  { name: "create_workspace", inputSchema: fields({ metadata: { ...object, additionalProperties: {} } }) },
]);

function assertUnchanged(result: CoerceResult, args: Record<string, unknown>) {
  assert.equal(result.arguments, args);
  assert.deepEqual(result, { arguments: args, changed: false, count: 0, paths: [] });
}

test("create_agent normalizes nested settings, features and labels in one pure, idempotent pass", () => {
  const args = {
    title: "test", provider: "codex/model", initialPrompt: '{"task":true}',
    settings: JSON.stringify({ thinkingOptionId: "high", features: '{"fast_mode":true}', systemPrompt: "[1]" }),
    labels: '{"key":"{}"}', extra: "{}",
  };
  const original = structuredClone({ args, createAgent });
  const expected = {
    arguments: {
      ...args, settings: { thinkingOptionId: "high", features: { fast_mode: true }, systemPrompt: "[1]" },
      labels: { key: "{}" },
    },
    changed: true, count: 3, paths: ["settings", "settings.features", "labels"],
  };
  assert.deepEqual(coerceArguments(args, createAgent), expected);
  assert.deepEqual(coerceToolArguments(paseo, "create_agent", args), expected);
  assert.deepEqual({ args, createAgent }, original);
  assertUnchanged(coerceToolArguments(paseo, "create_agent", expected.arguments), expected.arguments);

  const nested = Object.freeze({ settings: Object.freeze({ features: "{}" }) });
  assert.deepEqual(coerceArguments(nested, createAgent), {
    arguments: { settings: { features: {} } }, changed: true, count: 1, paths: ["settings.features"],
  });
  assert.equal(nested.settings.features, "{}");
});

test("list_agents and create_workspace accept stringified containers and leave native inputs alone", () => {
  const list = { statuses: ["idle", "running"], labels: { team: "ops" } };
  assert.deepEqual(coerceToolArguments(paseo, "list_agents", {
    statuses: ' ["idle","running"] ', labels: '{"team":"ops"}',
  }), { arguments: list, changed: true, count: 2, paths: ["statuses", "labels"] });
  assertUnchanged(coerceToolArguments(paseo, "list_agents", list), list);
  const workspace = { metadata: { issues: [1], notes: "{}" } };
  assert.deepEqual(coerceToolArguments(paseo, "create_workspace", { metadata: JSON.stringify(workspace.metadata) }),
    { arguments: workspace, changed: true, count: 1, paths: ["metadata"] });
  assertUnchanged(coerceToolArguments(paseo, "create_workspace", workspace), workspace);
});

test("string fields, malformed JSON, mismatches and double encoding are never unpacked", () => {
  for (const initialPrompt of ['{"a":1}', '["x"]']) {
    const args = { initialPrompt, settings: { systemPrompt: initialPrompt }, labels: { key: initialPrompt } };
    assertUnchanged(coerceArguments(args, createAgent), args);
  }
  for (const value of ["", "true", "null", "1", "{bad}", "[1,]", JSON.stringify("{}"), JSON.stringify("[]")]) {
    const args = { statuses: value, labels: value };
    assertUnchanged(coerceToolArguments(paseo, "list_agents", args), args);
  }
  const mismatch = { statuses: "{}", labels: "[1]" };
  assertUnchanged(coerceToolArguments(paseo, "list_agents", mismatch), mismatch);
});

test("type arrays and compositions take unions and intersections of the allowed containers", () => {
  const schemas = fields({
    nullable: { type: ["object", "null"] }, either: { type: ["object", "array"] },
    any: { anyOf: [object, array] }, one: { oneOf: [array, { type: "null" }] },
    all: { allOf: [object, {}] }, narrowed: { allOf: [{ type: ["object", "array"] }, array] },
    mismatch: { allOf: [{ type: ["object", "array"] }, array] },
  });
  const args = { nullable: "{}", either: "[]", any: "{}", one: "[]", all: "{}", narrowed: "[]", mismatch: "{}" };
  assert.deepEqual(coerceArguments(args, schemas), {
    arguments: { nullable: {}, either: [], any: {}, one: [], all: {}, narrowed: [], mismatch: "{}" },
    changed: true, count: 6, paths: ["nullable", "either", "any", "one", "all", "narrowed"],
  });
});

test("permissive, contradictory, boolean and unsupported schemas do not authorize conversions", () => {
  const args = { x: "{}", y: "[]" };
  for (const schema of [
    true, false, {}, { properties: { x: object } }, { items: object }, { type: ["object", "string"] },
    { type: ["array", "string"] }, { type: ["object", "invalid"] }, { anyOf: [object, {}] },
    { anyOf: [object, string] }, { oneOf: [string, array] }, { allOf: [object, string] }, { allOf: [array, object] },
    { allOf: [object, false] }, { oneOf: [object, true] }, { anyOf: [] },
  ]) assertUnchanged(coerceArguments(args, fields({ x: schema, y: schema })), args);
  for (const key of ["not", "if", "then", "else", "dependentSchemas", "unevaluatedProperties", "unevaluatedItems",
    "patternProperties", "$dynamicRef", "$id"]) {
    assertUnchanged(coerceArguments(args, fields({ x: { ...object, [key]: {} }, y: { ...array, [key]: {} } })), args);
  }
  assertUnchanged(coerceArguments(args, { properties: { x: object, y: array } }), args);
});

test("ambiguous parent alternatives never lend their child rules to another branch", () => {
  const args = { x: "{}", rows: ["{}"] };
  for (const key of ["anyOf", "oneOf"]) {
    for (const other of [fields({ x: string }), object, fields({ y: array })]) {
      const schema = { type: "object", [key]: [fields({ x: object }), other] };
      assertUnchanged(coerceArguments(args, schema), args);
    }
    const rows = { [key]: [{ ...array, items: object }, { ...array, items: string }] };
    assertUnchanged(coerceArguments(args, fields({ rows })), args);
  }
  const unambiguous = { anyOf: [fields({ x: object }), { type: "null" }] };
  assert.deepEqual(coerceArguments(args, unambiguous).arguments, { ...args, x: {} });
  assert.deepEqual(coerceArguments(args, { allOf: [fields({ x: object }), {}] }).arguments, { ...args, x: {} });
});

test("a union cannot borrow child constraints from an inapplicable container kind", () => {
  const args = { data: { x: "{}" }, rows: ["{}"] };
  const schema = fields({
    data: { anyOf: [{ ...array, properties: { x: object } }, object] },
    rows: { oneOf: [array, { ...object, items: object }] },
  });
  assertUnchanged(coerceArguments(args, schema), args);
  const typed = { anyOf: [fields({ x: object }), { ...array, items: object }] };
  assert.deepEqual(coerceArguments(args, fields({ data: typed, rows: typed })).arguments,
    { data: { x: {} }, rows: [{}] });
});

const ref = ($ref: string) => ({ $ref });

test("local pointers use RFC 6901 order, own keys and a per-chain cycle guard", () => {
  const shared = ref("#/$defs/obj");
  const schema = {
    ...fields({
      first: shared, second: { ...shared, description: "also object" }, old: ref("#/definitions/arr"),
      escaped: ref("#/$defs/~01"), slash: ref("#/$defs/a~1b"), loop: ref("#/$defs/a"),
      external: ref("https://example.org/#/$defs/obj"), other: ref("#/properties/first"),
      sibling: { ...shared, type: "string" }, nestedId: ref("#/$defs/scoped"), missing: ref("#/$defs/missing"),
    }),
    $defs: {
      obj: object, "~1": object, "/": array, "a/b": object, a: ref("#/$defs/b"), b: ref("#/$defs/a"),
      scoped: { ...object, $id: "other" },
    },
    definitions: { arr: array },
  };
  const args = {
    first: "{}", second: "{}", old: "[]", escaped: "{}", slash: "{}", loop: "{}", external: "{}",
    other: "{}", sibling: "{}", nestedId: "{}", missing: "{}",
  };
  assert.deepEqual(coerceArguments(args, schema), {
    arguments: { ...args, first: {}, second: {}, old: [], escaped: {}, slash: {} },
    changed: true, count: 5, paths: ["first", "second", "old", "escaped", "slash"],
  });
  assertUnchanged(coerceArguments(args, { ...schema, $id: "https://example.org/schema" }), args);
  assertUnchanged(coerceArguments(args, { ...fields({ first: shared }), $defs: Object.create({ obj: object }) }), args);
});

test("local pointers and schema arrays cannot use inherited indices", () => {
  const args = { a: "{}", b: "{}" };
  const schema = (choices: unknown[]) => ({
    ...fields({ a: ref("#/$defs/value/anyOf/0"), b: { anyOf: choices } }),
    $defs: { value: { anyOf: choices } },
  });
  assert.equal(coerceArguments(args, schema([object])).count, 2);
  const inherited = Object.setPrototypeOf(new Array(1), [object]);
  assertUnchanged(coerceArguments(args, schema(inherited)), args);
});

test("additionalProperties only handles unlisted keys and always redacts them", () => {
  const args = { data: { plain: "{}", ignored: "{}", secretKey: '{"inner":"[]"}' } };
  const data = { ...fields({ plain: string, ignored: true }), additionalProperties: fields({ inner: array }) };
  const got = coerceArguments(args, fields({ data }));
  assert.deepEqual(got, {
    arguments: { data: { plain: "{}", ignored: "{}", secretKey: { inner: [] } } },
    changed: true, count: 2, paths: ["data.*", "data.*.inner"],
  });
  for (const additionalProperties of [true, false, {}, { anyOf: [string, object] }])
    assertUnchanged(coerceArguments(args, fields({ data: { ...object, additionalProperties } })), args);
  assertUnchanged(coerceArguments(args, fields({ data: { ...data, patternProperties: { ".*": string } } })), args);
});

test("prefixItems reserves each position; only a schema-valued items applies to the tail", () => {
  const args = { rows: ["{}", "{}", "[]", "{}", "{}", { inner: "[]" }] };
  const rows = { ...array, prefixItems: [string, object, array, true], items: fields({ inner: array }) };
  assert.deepEqual(coerceArguments(args, fields({ rows })), {
    arguments: { rows: ["{}", {}, [], "{}", {}, { inner: [] }] }, changed: true, count: 4,
    paths: ["rows[]", "rows[]", "rows[]", "rows[].inner"],
  });
  for (const items of [true, false, [object]])
    assertUnchanged(coerceArguments(args, fields({ rows: { ...array, items } })), args);
});

test("own __proto__, constructor and prototype survive both parsing and safe recursive copying", () => {
  const keys = ["__proto__", "constructor", "prototype"];
  const args = Object.fromEntries(keys.map((key) => [key, '{"polluted":true}']));
  const schema = fields(Object.fromEntries(keys.map((key) => [key, object])));
  for (const target of [args, JSON.stringify(args)]) {
    const parsed = parseCall({ name: "test", arguments: target });
    assert.ok("arguments" in parsed);
    assert.deepEqual(parsed.arguments, args);
    assert.equal(Object.getPrototypeOf(parsed.arguments), Object.prototype);
    const result = coerceArguments(parsed.arguments, schema);
    assert.deepEqual(result.paths, keys);
    assert.equal(Object.getPrototypeOf(result.arguments), Object.prototype);
    for (const key of keys) {
      assert.ok(Object.hasOwn(result.arguments, key));
      assert.deepEqual(result.arguments[key], { polluted: true });
    }
  }
  const inherited = Object.create({ constructor: object, prototype: object });
  assertUnchanged(coerceArguments(args, fields(inherited)), args);
  assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
});

test("paths are capped independently of count and never contain dynamic keys or values", () => {
  const key = "a".repeat(80);
  const args = { [key]: "{}", ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`secret${i}`, '{"private":1}'])) };
  const got = coerceArguments(args, { ...fields({ [key]: object }), additionalProperties: object });
  assert.equal(got.count, 21);
  assert.deepEqual(got.paths, [key.slice(0, 64), ...Array(15).fill("*")]);
});

test("argument depth and node budgets include newly parsed subtrees and roll back earlier changes", () => {
  const schema = fields({ first: object, tail: array });
  const args = { first: "{}", tail: "[".repeat(16) + "0" + "]".repeat(16) };
  assertUnchanged(coerceArguments(args, schema), args);
  const atDepth = { ...args, tail: "[".repeat(15) + "0" + "]".repeat(15) };
  assert.equal(coerceArguments(atDepth, schema).count, 2);
  const wide = { first: "{}", tail: Array(2046).fill(null) };
  assertUnchanged(coerceArguments(wide, schema), wide);
  assert.equal(coerceArguments({ ...wide, tail: wide.tail.slice(1) }, schema).count, 1);
});

test("parse budgets count invalid attempts and cumulative UTF-8 bytes, not code units", () => {
  const schema = { ...object, additionalProperties: object };
  const candidates = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`p${i}`, "{}"]));
  assert.equal(coerceArguments(candidates, schema).count, 64);
  const tooMany = { ...candidates, extra: "{bad" };
  assertUnchanged(coerceArguments(tooMany, schema), tooMany);
  const big = JSON.stringify({ text: "汉".repeat(180_000) });
  const tooLarge = { first: big, second: big };
  assert.equal(coerceArguments({ first: big }, schema).count, 1);
  assertUnchanged(coerceArguments(tooLarge, schema), tooLarge);
});

test("schema expansion and ref depth budgets abort the whole tool, not sibling tools", () => {
  const args = { first: "{}", last: "{}" };
  function chain(length: number) {
    const entries = Array.from({ length }, (_, i) => [i, i === length - 1 ? object : ref(`#/$defs/${i + 1}`)]);
    return { ...fields({ first: object, last: ref("#/$defs/0") }), $defs: Object.fromEntries(entries) };
  }
  const expanded = fields({ first: object, last: { allOf: Array(1024).fill(object) } });
  assert.equal(coerceArguments(args, chain(16)).count, 2);
  assertUnchanged(coerceArguments(args, chain(17)), args);
  assertUnchanged(coerceArguments(args, expanded), args);
  const rules = buildCoercionRules([{ name: "tooBig", inputSchema: expanded }, { name: "ok", inputSchema: chain(2) }]);
  assertUnchanged(coerceToolArguments(rules, "tooBig", args), args);
  assert.equal(coerceToolArguments(rules, "ok", args).count, 2);
});

test("snapshots are immutable, case-sensitive and exclude meta-tools, duplicates and missing names", () => {
  const inputSchema = fields({ x: { type: "object", description: "unused" } });
  const tools = ["Foo", "foo", "dup", "dup", "dup", TOOL_SEARCH, TOOL_CALL, "__proto__"].map((name) => ({ name, inputSchema }));
  const rules = buildCoercionRules(tools);
  assert.ok(Object.isFrozen(rules));
  inputSchema.properties.x = string;
  tools[0].name = "renamed";
  const args = { x: "{}" };
  for (const name of ["Foo", "foo", "__proto__"])
    assert.deepEqual(coerceToolArguments(rules, name, args).arguments, { x: {} });
  for (const name of ["FOO", " Foo ", "dup", "renamed", TOOL_CALL, TOOL_SEARCH, "constructor", "unknown"]) {
    assert.ok(!Object.hasOwn(rules, name));
    assertUnchanged(coerceToolArguments(rules, name, args), args);
  }
});
