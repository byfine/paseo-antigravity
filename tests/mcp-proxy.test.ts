import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createMcpProxy, MetaToolCollision, paseoUpstream, type CoercionEvent, type McpProxy } from "../server/mcp-proxy.ts";
import { TOOL_CALL, TOOL_SEARCH, type Exposure } from "../server/mcp-tools.ts";

interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string; rpc?: Record<string, any> }
type Reply = (seen: Seen, res: ServerResponse, req: IncomingMessage) => void;
const tool = (name: string) => ({
  name, title: name, description: `${name} description`,
  inputSchema: { type: "object", properties: { value: { type: "string" } } },
});
const TOOLS = ["list_agents", "create_agent", "kill_agent", "rename_workspace"].map(tool);
const ok = (res: ServerResponse, id: unknown, result: unknown) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ result, jsonrpc: "2.0", id }));
};
/** A stateless upstream that lists TOOLS over two pages and echoes tool calls. */
const standard: Reply = ({ rpc }, res) => {
  if (rpc?.method === "tools/list")
    return ok(res, rpc.id, rpc.params?.cursor === "p2"
      ? { tools: TOOLS.slice(2), resultType: "complete" }
      : { tools: TOOLS.slice(0, 2), nextCursor: "p2", resultType: "complete", ttlMs: 0, _meta: { server: "fixture" } });
  if (rpc?.method === "tools/call")
    return ok(res, rpc.id, { content: [{ type: "text", text: `ran ${rpc.params.name}` }], echoed: rpc.params });
  if (rpc?.id === undefined) { res.writeHead(202).end(); return; }
  ok(res, rpc.id, { pong: rpc.method });
};
/**
 * The proxy reads the upstream list once before it listens. That first read is answered by
 * `firstRead` (a healthy two-page list by default) and kept apart in `preflight`; `seen`
 * and `reply` are what happens once agy talks to the proxy.
 */
async function fixture(reply: Reply = standard, options: { directTools?: string[]; path?: string;
  headers?: Record<string, string>; listTimeoutMs?: number; firstRead?: Reply; signal?: AbortSignal;
  onCoerced?: (event: CoercionEvent) => void } = {}) {
  const seen: Seen[] = [];
  const preflight: Seen[] = [];
  const exposures: Array<Omit<Exposure, "tools">> = [];
  const shadowed: string[][] = [];
  let started = false;
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let rpc: Record<string, any> | undefined;
      try { rpc = JSON.parse(body); } catch { /* not JSON */ }
      const entry = { method: req.method!, url: req.url!, headers: req.headers, body, rpc };
      (started ? seen : preflight).push(entry);
      (started ? reply : options.firstRead ?? standard)(entry, res, req);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as AddressInfo).port;
  const closeUpstream = async () => {
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  };
  const proxy = await createMcpProxy({
    upstream: new URL(`http://127.0.0.1:${port}${options.path ?? "/mcp/agents?callerAgentId=agent-1"}`),
    headers: options.headers ?? { Authorization: "Bearer upstream-token", "X-Session": "one" },
    directTools: options.directTools ?? ["create_agent"],
    onExposure: (exposure) => exposures.push(exposure),
    onCoerced: options.onCoerced,
    onShadowed: (names) => shadowed.push(names),
    listTimeoutMs: options.listTimeoutMs,
    signal: options.signal,
  }).catch(async (error) => {
    await closeUpstream();
    throw Object.assign(error, { preflight });
  });
  started = true;
  return {
    proxy, seen, preflight, exposures, shadowed,
    calls: () => seen.filter((entry) => entry.rpc?.method === "tools/call"),
    async close() {
      await proxy.close();
      await closeUpstream();
    },
  };
}
/** What a proxy that failed to start had asked the upstream. */
const sentBeforeStart = (error: unknown) => (error as { preflight: Seen[] }).preflight;
async function post(proxy: McpProxy, message: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(proxy.url, {
    method: "POST",
    headers: { ...proxy.headers, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}
const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
const call = (name: string, args?: unknown, id: unknown = 2) =>
  ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: { progressToken: "p" } } });

test("only Paseo's own injected HTTP server is recognized as proxiable", () => {
  const url = "http://127.0.0.1:6767/mcp/agents?callerAgentId=a";
  assert.equal(paseoUpstream("paseo", { type: "http", url })?.href, url);
  assert.ok(paseoUpstream("paseo", { type: "http", url: "http://[::1]:6767/mcp/agents" }));
  for (const [name, server] of [
    ["other", { type: "http", url }],
    ["paseo", { type: "sse", url }],
    ["paseo", { type: "stdio", command: "node" }],
    ["paseo", { type: "http", url: "http://127.0.0.1:6767/mcp/other" }],
    ["paseo", { type: "http", url: "https://127.0.0.1:6767/mcp/agents" }],
    ["paseo", { type: "http", url: "http://example.com/mcp/agents" }],
    ["paseo", { type: "http", url: "not a url" }],
    ["paseo", null],
  ] as const) assert.equal(paseoUpstream(name, server), undefined, JSON.stringify(server));
});

test("tools/list reads every upstream page and lists direct tools plus the two meta-tools", async () => {
  const f = await fixture();
  try {
    const got = await post(f.proxy, list, { "accept-encoding": "gzip", "mcp-protocol-version": "2025-11-25" });
    assert.equal(got.status, 200);
    assert.equal(got.body.id, 1);
    assert.deepEqual(got.body.result.tools.map((t: { name: string }) => t.name), ["create_agent", TOOL_SEARCH, TOOL_CALL]);
    assert.deepEqual(got.body.result.tools[0], TOOLS[1]);
    // Other result fields survive; pagination does not.
    assert.equal(got.body.result.resultType, "complete");
    assert.equal(got.body.result.ttlMs, 0);
    assert.deepEqual(got.body.result._meta, { server: "fixture" });
    assert.equal(got.body.result.nextCursor, undefined);
    assert.deepEqual(f.seen.map((entry) => entry.rpc?.params?.cursor), [undefined, "p2"]);
    for (const entry of f.seen) {
      assert.equal(entry.url, "/mcp/agents?callerAgentId=agent-1");
      assert.equal(entry.headers.authorization, "Bearer upstream-token");
      assert.equal(entry.headers["x-session"], "one");
      assert.equal(entry.headers["accept-encoding"], undefined);
      assert.equal(entry.headers["mcp-protocol-version"], "2025-11-25");
    }
    assert.deepEqual(f.exposures, [{ direct: ["create_agent"], deferred: 3, overflow: [], shadowed: [] }]);
    const cursor = await post(f.proxy, { ...list, params: { cursor: "p2" } });
    assert.equal(cursor.body.error.code, -32602);
  } finally { await f.close(); }
});

test("a failing upstream page fails the whole list instead of returning part of it", async () => {
  for (const [name, reply, code] of [
    ["rpc error", (({ rpc }, res) => rpc!.params?.cursor
      ? ok(res, rpc!.id, undefined) : standard({ rpc } as Seen, res, undefined as never)) as Reply, -32603],
    ["relayed error", (({ rpc }, res) => { res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc!.id, error: { code: -32001, message: "denied" } })); }) as Reply, -32001],
    ["http 500", ((_, res) => { res.writeHead(500).end("boom"); }) as Reply, -32603],
    ["not json", ((_, res) => { res.writeHead(200).end("<html>"); }) as Reply, -32603],
    ["cursor loop", (({ rpc }, res) => ok(res, rpc!.id, { tools: [tool("a")], nextCursor: "same" })) as Reply, -32603],
    ["cursor is not a string", (({ rpc }, res) => ok(res, rpc!.id, { tools: [tool("a")], nextCursor: 2 })) as Reply, -32603],
    ["cursor is an object", (({ rpc }, res) => ok(res, rpc!.id, { tools: [tool("a")], nextCursor: {} })) as Reply, -32603],
    ["bad tool", (({ rpc }, res) => ok(res, rpc!.id, { tools: [{ description: "nameless" }] })) as Reply, -32603],
    ["dropped", ((_, res) => { res.destroy(); }) as Reply, -32603],
  ] as const) {
    const f = await fixture(reply);
    try {
      const got = await post(f.proxy, list);
      assert.equal(got.status, 200, name);
      assert.equal(got.body.id, 1, name);
      assert.equal(got.body.error.code, code, name);
      assert.equal(got.body.result, undefined, name);
    } finally { await f.close(); }
  }
});

test("a missing, null or empty cursor ends the list", async () => {
  for (const nextCursor of [undefined, null, ""]) {
    const f = await fixture(({ rpc }, res) => ok(res, rpc!.id, { tools: TOOLS, nextCursor }));
    try {
      assert.equal((await post(f.proxy, list)).body.result.tools.length, 3);
      assert.equal(f.seen.length, 1);
    } finally { await f.close(); }
  }
});

test("an upstream list that never answers is abandoned at the deadline", async () => {
  const f = await fixture(() => {}, { listTimeoutMs: 50 });
  try {
    const started = Date.now();
    assert.equal((await post(f.proxy, list)).body.error.code, -32603);
    assert.ok(Date.now() - started < 2000);
  } finally { await f.close(); }
});

test("an SSE tools/list reply is understood", async () => {
  const f = await fixture(({ rpc }, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n` +
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc!.id, result: { tools: TOOLS } })}\n\n`);
  });
  try {
    const got = await post(f.proxy, list);
    assert.deepEqual(got.body.result.tools.map((t: { name: string }) => t.name), ["create_agent", TOOL_SEARCH, TOOL_CALL]);
  } finally { await f.close(); }
});

test("tool_search answers locally from the session's current list, direct tools included", async () => {
  const f = await fixture();
  try {
    await post(f.proxy, list);
    const got = await post(f.proxy, call(TOOL_SEARCH, { query: "create_agent kill" }));
    assert.equal(got.body.id, 2);
    assert.equal(got.body.result.isError, undefined);
    assert.equal(got.body.result.resultType, undefined);
    const found = JSON.parse(got.body.result.content[0].text);
    assert.deepEqual(found.tools.map((t: { name: string }) => t.name), ["create_agent", "kill_agent"]);
    assert.deepEqual(found.tools[1].inputSchema, TOOLS[2].inputSchema);
    assert.equal(f.calls().length, 0);
    const modern = await post(f.proxy, call(TOOL_SEARCH, { query: "nothing matches" }),
      { "mcp-method": "tools/call", "mcp-name": TOOL_SEARCH, "mcp-protocol-version": "2026-07-28" });
    assert.equal(modern.body.result.resultType, "complete");
    assert.deepEqual(JSON.parse(modern.body.result.content[0].text).available, TOOLS.map((t) => t.name));
  } finally { await f.close(); }
});

test("tool_call forwards the real tool exactly once and returns the upstream reply unchanged", async () => {
  const f = await fixture();
  try {
    const modern = { "mcp-protocol-version": "2026-07-28" };
    await post(f.proxy, { ...list, params: { _meta: { own: true } } }, { ...modern, "mcp-method": "tools/list" });
    f.seen.length = 0;
    const got = await post(f.proxy, call(TOOL_CALL, { name: "kill_agent", arguments: { agentId: "a", toolSummary: "inner" } }, "call-1"),
      { ...modern, "mcp-method": "tools/call", "mcp-name": TOOL_CALL });
    assert.equal(got.status, 200);
    // agy never sends toolSummary to a tool; one inside the arguments is dropped the same way.
    assert.deepEqual(got.body, { result: { content: [{ type: "text", text: "ran kill_agent" }],
      echoed: { name: "kill_agent", arguments: { agentId: "a" }, _meta: { progressToken: "p" } } }, jsonrpc: "2.0", id: "call-1" });
    const calls = f.calls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["mcp-name"], "kill_agent");
    assert.equal(calls[0].headers["mcp-method"], "tools/call");
    assert.equal(calls[0].headers.authorization, "Bearer upstream-token");
    assert.equal(Number(calls[0].headers["content-length"]), Buffer.byteLength(calls[0].body));
    // The session's list is re-read with agy's own list request, page by page.
    const reads = f.seen.filter((entry) => entry.rpc?.method === "tools/list");
    assert.deepEqual(reads.map((entry) => entry.rpc!.params), [{ _meta: { own: true } }, { _meta: { own: true }, cursor: "p2" }]);
    for (const read of reads) {
      assert.equal(read.headers["mcp-method"], "tools/list");
      assert.equal(read.headers["mcp-name"], undefined);
      assert.equal(read.headers["mcp-protocol-version"], "2026-07-28");
    }
    const bare = await post(f.proxy, call(TOOL_CALL, { name: "list_agents" }));
    assert.deepEqual(bare.body.result.echoed.arguments, {});
    assert.equal(f.calls()[1].headers["mcp-name"], undefined);
  } finally { await f.close(); }
});

test("the proxy reads the list itself before it listens, as the modern protocol and then the handshake one", async () => {
  const f = await fixture();
  try {
    // Two pages, with this session's own address and credentials, before agy knows the URL.
    assert.deepEqual(f.preflight.map((entry) => [entry.rpc!.method, entry.rpc!.params.cursor]), [["tools/list", undefined], ["tools/list", "p2"]]);
    for (const entry of f.preflight) {
      assert.equal(entry.url, "/mcp/agents?callerAgentId=agent-1");
      assert.equal(entry.headers.authorization, "Bearer upstream-token");
      assert.equal(entry.headers["mcp-method"], "tools/list");
      assert.equal(entry.headers["mcp-protocol-version"], "2026-07-28");
      assert.equal(entry.rpc!.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    }
    assert.equal(f.seen.length, 0);
    // A meta-tool call before agy lists tools re-reads the list with that same request.
    assert.equal((await post(f.proxy, call(TOOL_CALL, { name: "kill_agent" }))).body.result.echoed.name, "kill_agent");
    assert.equal(f.seen[0].headers["mcp-method"], "tools/list");
  } finally { await f.close(); }
  // An upstream that refuses the modern request is read with the handshake-era one.
  const legacy = await fixture(standard, { firstRead: (entry, res, req) => entry.headers["mcp-method"]
    ? ok(res, entry.rpc!.id, undefined) : standard(entry, res, req) });
  try {
    assert.deepEqual(legacy.preflight.map((entry) => entry.headers["mcp-method"]), ["tools/list", undefined, undefined]);
    assert.deepEqual(legacy.preflight.at(-1)!.rpc!.params, { cursor: "p2" });
    assert.equal((await post(legacy.proxy, call(TOOL_SEARCH, { query: "kill_agent" }))).body.result.isError, undefined);
    assert.equal(legacy.seen[0].headers["mcp-method"], undefined);
  } finally { await legacy.close(); }
});

test("no proxy is started when the upstream cannot be read or already owns a meta-tool name", async () => {
  for (const name of [TOOL_CALL, TOOL_SEARCH]) {
    const error = await fixture(standard, { firstRead: ({ rpc }, res) => ok(res, rpc!.id, { tools: [...TOOLS, tool(name)] }) })
      .then(() => undefined, (e) => e);
    assert.ok(error instanceof MetaToolCollision);
    assert.deepEqual(error.names, [name]);
    // Decided on the first readable list: the other protocol shape is not tried.
    assert.equal(sentBeforeStart(error).length, 1);
  }
  for (const firstRead of [
    ((_, res) => { res.writeHead(500).end(); }) as Reply,
    ((_, res) => { res.destroy(); }) as Reply,
    (({ rpc }, res) => ok(res, rpc!.id, { tools: "nope" })) as Reply,
  ]) {
    const error = await fixture(standard, { firstRead }).then(() => undefined, (e) => e);
    assert.ok(error instanceof Error && !(error instanceof MetaToolCollision));
    assert.equal(sentBeforeStart(error).length, 2);
  }
  // A first read that hangs holds the session's open for one deadline, not one per attempt
  // or per page.
  const started = Date.now();
  const hung = await fixture(standard, { firstRead: () => {}, listTimeoutMs: 300 }).then(() => undefined, (e) => e);
  assert.ok(hung instanceof Error && !(hung instanceof MetaToolCollision));
  assert.equal(sentBeforeStart(hung).length, 1);
  assert.ok(Date.now() - started < 2000);
  const slow = await fixture(standard, { listTimeoutMs: 300, firstRead: ({ rpc }, res) =>
    void setTimeout(() => ok(res, rpc!.id, { tools: TOOLS, nextCursor: `c${rpc!.params.cursor ?? ""}x` }), 120) })
    .then(() => undefined, (e) => e);
  assert.ok(slow instanceof Error);
  // Pages answer at 120, 240 and 360 ms: the third is cut off, and no fourth is asked for.
  assert.ok(sentBeforeStart(slow).length <= 3);
});

test("a start that is abandoned stops reading at once and never listens", async () => {
  // While the upstream holds the first read.
  const controller = new AbortController();
  let asked!: () => void;
  const reading = new Promise<void>((resolve) => { asked = resolve; });
  let dropped = 0;
  const starting = fixture(standard, { signal: controller.signal, listTimeoutMs: 5000,
    firstRead: (_, res) => { res.once("close", () => { dropped++; }); asked(); } })
    .then(() => "started", (error) => error);
  await reading;
  const at = Date.now();
  controller.abort();
  const stopped = await starting;
  assert.ok(stopped instanceof Error && !(stopped instanceof MetaToolCollision));
  assert.ok(Date.now() - at < 1000);
  // One request, cut off, and no second attempt in the other protocol shape.
  assert.equal(sentBeforeStart(stopped).length, 1);
  for (let i = 0; i < 50 && dropped === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(dropped, 1);
  // Abandoned before it began: nothing is sent at all.
  const early = new AbortController();
  early.abort();
  const never = await fixture(standard, { signal: early.signal }).then(() => "started", (error) => error);
  assert.ok(never instanceof Error);
  assert.equal(sentBeforeStart(never).length, 0);
  // Abandoned between two pages: the next page is not asked for.
  const between = new AbortController();
  const paged = await fixture(standard, { signal: between.signal, firstRead: ({ rpc }, res) => {
    between.abort();
    ok(res, rpc!.id, { tools: TOOLS, nextCursor: "next" });
  } }).then(() => "started", (error) => error);
  assert.ok(paged instanceof Error);
  assert.equal(sentBeforeStart(paged).length, 1);
  // A long-lived signal is left clean by every outcome: failed, refused and started.
  const reused = new AbortController();
  let attached = 0;
  const { addEventListener, removeEventListener } = reused.signal;
  reused.signal.addEventListener = function (...args: Parameters<typeof addEventListener>) { attached++; return addEventListener.apply(this, args); };
  reused.signal.removeEventListener = function (...args: Parameters<typeof removeEventListener>) { attached--; return removeEventListener.apply(this, args); };
  await fixture(standard, { signal: reused.signal, firstRead: (_, res) => { res.writeHead(500).end(); } }).catch(() => {});
  await fixture(standard, { signal: reused.signal, firstRead: ({ rpc }, res) => ok(res, rpc!.id, { tools: [tool(TOOL_CALL)] }) }).catch(() => {});
  await (await fixture(standard, { signal: reused.signal })).close();
  assert.equal(attached, 0);
  // A signal that fires after the proxy started does not touch it.
  const late = new AbortController();
  const f = await fixture(standard, { signal: late.signal });
  try {
    late.abort();
    assert.equal((await post(f.proxy, list)).body.result.tools.length, 3);
  } finally { await f.close(); }
});

test("tool_call rejects targets outside the session's list without calling the upstream", async () => {
  const f = await fixture();
  try {
    await post(f.proxy, list);
    for (const args of [undefined, {}, { name: "delete_everything" }, { name: TOOL_CALL, arguments: { name: "kill_agent" } },
      { name: TOOL_SEARCH, arguments: {} }, { name: "kill_agent", arguments: "text" }, { name: 7 }]) {
      const got = await post(f.proxy, call(TOOL_CALL, args));
      assert.equal(got.body.result.isError, true, JSON.stringify(args));
      assert.equal(typeof got.body.result.content[0].text, "string");
    }
    assert.equal(f.calls().length, 0);
  } finally { await f.close(); }
});

test("direct calls and every other message reach the upstream byte for byte", async () => {
  const f = await fixture();
  try {
    const direct = JSON.stringify(call("create_agent", { prompt: "中文" }));
    assert.equal((await post(f.proxy, direct)).body.result.echoed.name, "create_agent");
    const ping = `{"jsonrpc":"2.0",  "id":9,"method":"server/discover","params":{"x":1}}`;
    assert.deepEqual((await post(f.proxy, ping, { "mcp-method": "server/discover" })).body.result, { pong: "server/discover" });
    assert.equal((await post(f.proxy, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)).status, 202);
    assert.deepEqual(f.seen.map((entry) => entry.body), [direct, ping,
      `{"jsonrpc":"2.0","method":"notifications/initialized"}`]);
    // Neither tool method is a notification: without an id it is refused, not forwarded.
    for (const method of ["tools/list", "tools/call"]) {
      const refused = await post(f.proxy, { jsonrpc: "2.0", method, params: { name: "create_agent" } });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error.code, -32600);
    }
    assert.equal(f.seen.length, 3);
    assert.equal(f.seen[1].headers["mcp-method"], "server/discover");
    const get = await fetch(f.proxy.url, { headers: f.proxy.headers });
    assert.equal(get.status, 202);
    assert.equal(f.seen.at(-1)!.method, "GET");
  } finally { await f.close(); }
});

// Put the relevant schema on page two; later lists deliberately return a different schema.
const agentPreflight: Reply = ({ rpc }, res) => ok(res, rpc!.id, rpc!.params?.cursor === "p2"
  ? { tools: [{ name: "create_agent", inputSchema: { type: "object", properties: {
    initialPrompt: { type: "string" },
    settings: { type: "object", properties: { features: { type: "object" } } },
    labels: { type: "object", additionalProperties: { type: "object" } },
  } } }] }
  : { tools: [tool("list_agents")], nextCursor: "p2" });

test("direct calls without conversions preserve the original bytes, skip listing and emit nothing", async () => {
  const events: CoercionEvent[] = [];
  const f = await fixture(standard, { firstRead: agentPreflight, onCoerced: e => events.push(e) });
  try {
    const bodies = [
      { settings: { features: { fast_mode: true } }, labels: {} },
      { initialPrompt: '{"task":"中文"}' }, { initialPrompt: "{not JSON" }, { settings: "{bad" },
      null, [], "{}", undefined,
    ].map(args => "  " + JSON.stringify(call("create_agent", args), null, 2) + "\n");
    for (const body of bodies) assert.equal((await post(f.proxy, body)).status, 200);
    assert.deepEqual(f.seen.map(entry => entry.body), bodies);
    assert.deepEqual(events, []);
  } finally { await f.close(); }
});

test("direct and meta calls use the same preflight snapshot, never the latest membership schema", async () => {
  const events: CoercionEvent[] = [];
  const f = await fixture(standard, { firstRead: agentPreflight, onCoerced: e => events.push(e) });
  try {
    const args = { initialPrompt: '{"secret":"prompt"}',
      settings: JSON.stringify({ features: '{"fast_mode":true}' }),
      labels: JSON.stringify({ confidentialKey: '{"private":"sensitive"}' }) };
    const expected = { initialPrompt: args.initialPrompt, settings: { features: { fast_mode: true } },
      labels: { confidentialKey: { private: "sensitive" } } };
    const approved = f.proxy.coerce("create_agent", args);
    assert.deepEqual(approved.arguments, expected);
    assert.equal(f.preflight.length, 2);
    assert.equal(f.seen.length, 0);
    const listed = await post(f.proxy, list);
    assert.deepEqual(listed.body.result.tools[0].inputSchema, tool("create_agent").inputSchema);
    const search = await post(f.proxy, call(TOOL_SEARCH, { query: "create_agent" }));
    assert.deepEqual(JSON.parse(search.body.result.content[0].text).tools[0].inputSchema, tool("create_agent").inputSchema);
    assert.deepEqual(f.proxy.coerce("create_agent", args), approved);
    assert.deepEqual(events, []);
    f.seen.length = 0;
    await post(f.proxy, call("create_agent", args, "direct"));
    assert.deepEqual(f.seen.map(entry => entry.rpc?.method), ["tools/call"]);
    await post(f.proxy, call(TOOL_CALL, { name: "create_agent",
      arguments: JSON.stringify({ ...args, toolSummary: "not forwarded" }) }, "meta"), { "mcp-name": TOOL_CALL });
    assert.deepEqual(f.seen.map(entry => entry.rpc?.method), ["tools/call", "tools/list", "tools/list", "tools/call"]);
    assert.equal(f.calls()[1].headers["mcp-name"], "create_agent");
    assert.deepEqual(f.calls().map(entry => entry.rpc), ["direct", "meta"].map(id => call("create_agent", expected, id)));
    assert.deepEqual(events, ["direct", "meta"].map(route => ({
      tool: "create_agent", route, count: 4, paths: ["settings", "settings.features", "labels", "labels.*"],
    })));
    assert.doesNotMatch(JSON.stringify(events), /confidentialKey|sensitive|private|prompt|fast_mode/);
    await post(f.proxy, call(TOOL_CALL, { name: "create_agent", arguments: "{}" }));
    assert.equal(events.length, 2, "unwrapping alone is not a schema coercion");
  } finally { await f.close(); }
});

test("concurrent calls and sessions never share schemas, arguments or event counts", async () => {
  const events: CoercionEvent[] = [];
  const a = await fixture(standard, { firstRead: agentPreflight, onCoerced: e => events.push(e) });
  const b = await fixture(standard, { onCoerced: e => events.push(e) });
  try {
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const f = i % 2 ? a : b;
      const args = { settings: JSON.stringify({ id: i }) };
      const reply = await post(f.proxy, call("create_agent", args, i));
      assert.deepEqual(reply.body.result.echoed.arguments, i % 2 ? { settings: { id: i } } : args);
    }));
    assert.equal(a.seen.length, 6);
    assert.equal(b.seen.length, 6);
    assert.deepEqual(events, Array(6).fill({ tool: "create_agent", route: "direct", count: 1, paths: ["settings"] }));
  } finally { await Promise.all([a.close(), b.close()]); }
});

test("failed reserialization forwards the original direct body once without reporting a change", async () => {
  const events: CoercionEvent[] = [];
  const f = await fixture(({ rpc }, res) => ok(res, rpc!.id, {}), {
    firstRead: agentPreflight, onCoerced: e => events.push(e),
  });
  try {
    // An extension outside the arguments exceeds JSON.stringify's stack, not the coercion budget.
    const original = JSON.stringify(call("create_agent", { settings: "{}" })).slice(0, -1)
      + ',"extension":' + "[".repeat(30000) + "0" + "]".repeat(30000) + "}";
    assert.equal((await post(f.proxy, original)).status, 200);
    assert.deepEqual(f.seen.map(entry => entry.body), [original]);
    assert.deepEqual(events, []);
  } finally { await f.close(); }
});

test("failed lists prevent forwarding; a throwing callback and a dropped call never cause retries", async () => {
  let listsFail = true, callsFail = false;
  const events: CoercionEvent[] = [];
  const f = await fixture((entry, res, req) => {
    if (entry.rpc?.method === "tools/list" && listsFail) return res.writeHead(503).end();
    if (entry.rpc?.method === "tools/call" && callsFail) return res.destroy();
    standard(entry, res, req);
  }, { firstRead: agentPreflight, onCoerced: e => { events.push(e); throw Error("logger failed"); } });
  try {
    const args = { settings: "{}" };
    const meta = call(TOOL_CALL, { name: "create_agent", arguments: args });
    assert.equal((await post(f.proxy, meta)).body.error.code, -32603);
    assert.equal(f.calls().length, 0);
    assert.equal(events.length, 0);
    listsFail = false;
    for (callsFail of [false, true]) {
      for (const message of [call("create_agent", args), meta]) {
        const reply = await post(f.proxy, message);
        assert.equal(reply.status, callsFail ? 502 : 200);
        if (!callsFail) assert.deepEqual(reply.body.result.echoed.arguments, { settings: {} });
      }
    }
    assert.equal(f.calls().length, 4);
    assert.deepEqual(events.map(e => e.route), ["direct", "meta", "direct", "meta"]);
  } finally { await f.close(); }
});

test("the proxy rejects a wrong secret, path, host or message shape", async () => {
  const f = await fixture();
  try {
    const url = new URL(f.proxy.url);
    assert.match(f.proxy.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.match(f.proxy.headers.Authorization, /^Bearer [A-Za-z0-9_-]{43}$/);
    assert.equal((await post(f.proxy, list, { Authorization: "Bearer upstream-token" })).status, 401);
    assert.equal((await post(f.proxy, list, { Authorization: "" })).status, 401);
    assert.equal((await fetch(`${f.proxy.url}?callerAgentId=x`, { method: "POST", headers: f.proxy.headers, body: "{}" })).status, 404);
    assert.equal((await fetch(`${url.origin}/.well-known/oauth-protected-resource`)).status, 404);
    assert.equal((await fetch(`${url.origin}/mcp/agents`, { method: "POST", headers: f.proxy.headers, body: "{}" })).status, 404);
    const foreignHost = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: url.port, path: "/mcp", method: "POST",
        headers: { ...f.proxy.headers, host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.once("error", reject).end(JSON.stringify(list));
    });
    assert.equal(foreignHost, 404);
    assert.equal((await post(f.proxy, "not json")).body.error.code, -32700);
    for (const batch of [[list], [call(TOOL_CALL, { name: "kill_agent" })], "text", 7, null])
      assert.equal((await post(f.proxy, JSON.stringify(batch))).body.error.code, -32600);
    assert.equal(f.seen.length, 0);
  } finally { await f.close(); }
});

test("a failed call is reported once and never retried", async () => {
  const f = await fixture(({ rpc }, res) => rpc!.method === "tools/list" ? ok(res, rpc!.id, { tools: TOOLS }) : res.destroy());
  try {
    await post(f.proxy, list);
    for (const message of [call(TOOL_CALL, { name: "kill_agent" }), call("create_agent", {})]) {
      const got = await post(f.proxy, message);
      assert.equal(got.status, 502);
      assert.equal(got.body.id, 2);
      assert.equal(got.body.error.code, -32603);
    }
    assert.equal(f.calls().length, 2);
  } finally { await f.close(); }
});

test("cancelling a call reaches the upstream, and close ends open streams", async () => {
  let closed!: () => void;
  const upstreamClosed = new Promise<void>((resolve) => { closed = resolve; });
  const f = await fixture(({ rpc }, res, req) => {
    if (rpc!.method === "tools/list") return ok(res, rpc!.id, { tools: TOOLS });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": open\n\n");
    if (rpc!.method === "tools/call") req.socket.once("close", closed);
  });
  try {
    await post(f.proxy, list);
    const abort = new AbortController();
    const pending = fetch(f.proxy.url, { method: "POST", signal: abort.signal,
      headers: { ...f.proxy.headers, "content-type": "application/json" },
      body: JSON.stringify(call(TOOL_CALL, { name: "kill_agent" })) });
    const res = await pending;
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    abort.abort();
    await upstreamClosed;
    // A long-lived subscription stream ends when the proxy closes.
    const stream = await fetch(f.proxy.url, { method: "POST", headers: { ...f.proxy.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "subscriptions/listen", params: {} }) });
    const reader = stream.body!.getReader();
    await reader.read();
    await f.proxy.close();
    await assert.rejects(async () => { while (!(await reader.read()).done); });
    await assert.rejects(fetch(f.proxy.url, { method: "POST", headers: f.proxy.headers, body: "{}" }));
    await f.proxy.close();
  } finally { await f.close(); }
});

test("concurrent sessions keep their own upstream, credentials and secret", async () => {
  const a = await fixture(standard, { path: "/mcp/agents?callerAgentId=a", headers: { Authorization: "Bearer token-a" } });
  const b = await fixture(standard, { path: "/mcp/agents?callerAgentId=b", headers: { Authorization: "Bearer token-b" }, directTools: [] });
  try {
    assert.notEqual(a.proxy.url, b.proxy.url);
    assert.notEqual(a.proxy.headers.Authorization, b.proxy.headers.Authorization);
    assert.equal((await post(a.proxy, list, b.proxy.headers)).status, 401);
    await Promise.all([post(a.proxy, list), post(b.proxy, list)]);
    const [fromA, fromB] = await Promise.all([
      post(a.proxy, call(TOOL_CALL, { name: "kill_agent", arguments: { from: "a" } })),
      post(b.proxy, call(TOOL_CALL, { name: "kill_agent", arguments: { from: "b" } })),
    ]);
    assert.deepEqual(fromA.body.result.echoed.arguments, { from: "a" });
    assert.deepEqual(fromB.body.result.echoed.arguments, { from: "b" });
    for (const [f, id] of [[a, "a"], [b, "b"]] as const) {
      assert.ok(f.seen.length > 0);
      for (const entry of f.seen) {
        assert.equal(entry.url, `/mcp/agents?callerAgentId=${id}`);
        assert.equal(entry.headers.authorization, `Bearer token-${id}`);
      }
    }
    assert.deepEqual((await post(b.proxy, list)).body.result.tools.map((t: { name: string }) => t.name), [TOOL_SEARCH, TOOL_CALL]);
  } finally { await a.close(); await b.close(); }
});

test("tool_search and tool_call stay the proxy's for the whole session", async () => {
  let tools = TOOLS;
  const f = await fixture(({ rpc }, res) => rpc!.method === "tools/list"
    ? ok(res, rpc!.id, { tools }) : ok(res, rpc!.id, { upstream: rpc!.params }));
  try {
    await post(f.proxy, list);
    // An approval for kill_agent is now pending. Meanwhile the upstream gains its own
    // tool_call and agy lists tools again. The names must still be the proxy's.
    tools = [...TOOLS, tool(TOOL_CALL), tool(TOOL_SEARCH)];
    const relisted = await post(f.proxy, list);
    assert.deepEqual(relisted.body.result.tools.map((t: { name: string }) => t.name), ["create_agent", TOOL_SEARCH, TOOL_CALL]);
    assert.notDeepEqual(relisted.body.result.tools[2], tool(TOOL_CALL));
    assert.deepEqual(f.exposures.at(-1), { direct: ["create_agent"], deferred: 3, overflow: [], shadowed: [TOOL_CALL, TOOL_SEARCH] });
    // The approved call still runs the tool the card showed, never the upstream's tool_call.
    const approved = await post(f.proxy, call(TOOL_CALL, { name: "kill_agent", arguments: { agentId: "a" } }));
    assert.deepEqual(approved.body.result.upstream, { name: "kill_agent", arguments: { agentId: "a" }, _meta: { progressToken: "p" } });
    assert.deepEqual(f.calls().map((entry) => entry.rpc!.params.name), ["kill_agent"]);
    // The hidden upstream tools cannot be reached or found through the meta-tools either.
    assert.equal((await post(f.proxy, call(TOOL_CALL, { name: TOOL_CALL, arguments: {} }))).body.result.isError, true);
    const found = JSON.parse((await post(f.proxy, call(TOOL_SEARCH, { query: "tool_call tool_search" }))).body.result.content[0].text);
    assert.ok(!found.tools.some((t: { name: string }) => t.name === TOOL_CALL || t.name === TOOL_SEARCH));
    assert.equal(f.calls().length, 1);
    // Reported once, however many lists and calls see it.
    assert.deepEqual(f.shadowed, [[TOOL_CALL, TOOL_SEARCH]]);
  } finally { await f.close(); }
});

test("a same-named upstream tool that appears before agy's first list changes nothing", async () => {
  // The proxy's own first read is clean; by the time agy talks to it the upstream has its
  // own tool_call. Either first message from agy must find the names the proxy's.
  const grown = [...TOOLS, tool(TOOL_CALL)];
  const reply: Reply = ({ rpc }, res) => rpc!.method === "tools/list"
    ? ok(res, rpc!.id, { tools: grown }) : ok(res, rpc!.id, { upstream: rpc!.params });
  const callFirst = await fixture(reply);
  try {
    // An approval can be on screen before agy has listed anything; its call comes first.
    const approved = await post(callFirst.proxy, call(TOOL_CALL, { name: "kill_agent", arguments: { agentId: "a" } }));
    assert.deepEqual(approved.body.result.upstream, { name: "kill_agent", arguments: { agentId: "a" }, _meta: { progressToken: "p" } });
    assert.deepEqual(callFirst.calls().map((entry) => entry.rpc!.params.name), ["kill_agent"]);
    assert.deepEqual(callFirst.shadowed, [[TOOL_CALL]]);
    // The upstream's tool_call cannot be reached by naming it either.
    assert.equal((await post(callFirst.proxy, call(TOOL_CALL, { name: TOOL_CALL, arguments: { name: "kill_agent" } }))).body.result.isError, true);
    assert.equal(callFirst.calls().length, 1);
  } finally { await callFirst.close(); }
  const listFirst = await fixture(reply);
  try {
    const listed = (await post(listFirst.proxy, list)).body.result.tools;
    assert.deepEqual(listed.map((t: { name: string }) => t.name), ["create_agent", TOOL_SEARCH, TOOL_CALL]);
    assert.notDeepEqual(listed[2], tool(TOOL_CALL));
    assert.match(listed[2].description, /Run a Paseo tool by exact name/);
    assert.deepEqual(listFirst.shadowed, [[TOOL_CALL]]);
    assert.equal((await post(listFirst.proxy, call(TOOL_CALL, { name: "kill_agent" }))).body.result.upstream.name, "kill_agent");
    assert.deepEqual(listFirst.shadowed, [[TOOL_CALL]]);
  } finally { await listFirst.close(); }
});

test("an upstream tool that takes a meta-tool name is reported even if agy never lists again", async () => {
  let tools = TOOLS;
  const f = await fixture(({ rpc }, res) => rpc!.method === "tools/list"
    ? ok(res, rpc!.id, { tools }) : ok(res, rpc!.id, { upstream: rpc!.params }));
  try {
    await post(f.proxy, list);
    tools = [...TOOLS, tool(TOOL_CALL)];
    assert.deepEqual(f.shadowed, []);
    const got = await post(f.proxy, call(TOOL_CALL, { name: "kill_agent" }));
    assert.equal(got.body.result.upstream.name, "kill_agent");
    assert.deepEqual(f.shadowed, [[TOOL_CALL]]);
  } finally { await f.close(); }
});

test("an upstream request that cannot be built stops the proxy from starting, cleanly", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // Node refuses to send a header value with a line break.
    const error = await fixture(standard, { headers: { Authorization: "Bearer bad\nvalue" } }).then(() => undefined, (e) => e);
    assert.ok(error instanceof Error && !(error instanceof MetaToolCollision));
    assert.equal(sentBeforeStart(error).length, 0);
    // The header value itself must not surface in the error.
    assert.ok(!String(error.message).includes("bad"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("an SSE list reply is taken as soon as it arrives, even if the stream stays open", async () => {
  const f = await fixture(({ rpc }, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Split across writes, then left open as a long-lived stream would be.
    const event = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc!.id, result: { tools: TOOLS } })}\n\n`;
    res.write(event.slice(0, 40));
    setTimeout(() => res.write(event.slice(40)), 20);
  }, { listTimeoutMs: 5000 });
  try {
    const started = Date.now();
    const got = await post(f.proxy, list);
    assert.deepEqual(got.body.result.tools.map((t: { name: string }) => t.name), ["create_agent", TOOL_SEARCH, TOOL_CALL]);
    assert.ok(Date.now() - started < 2000);
  } finally { await f.close(); }
});

test("a subscription's response headers reach agy before its first event", async () => {
  const f = await fixture((_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    setTimeout(() => res.end("data: late\n\n"), 400);
  });
  try {
    const started = Date.now();
    const res = await fetch(f.proxy.url, { method: "POST", headers: { ...f.proxy.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "subscriptions/listen", params: {} }) });
    assert.ok(Date.now() - started < 300, `headers took ${Date.now() - started}ms`);
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    assert.equal(await res.text(), "data: late\n\n");
  } finally { await f.close(); }
});

test("an oversized request is answered with 413 instead of a dropped connection", async () => {
  const f = await fixture();
  try {
    const got = await post(f.proxy, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(17 * 1024 * 1024) } }));
    assert.equal(got.status, 413);
    assert.equal(got.body.error.code, -32600);
    assert.equal(f.seen.length, 0);
    // The proxy keeps serving afterwards.
    assert.equal((await post(f.proxy, { jsonrpc: "2.0", id: 2, method: "ping" })).status, 200);
  } finally { await f.close(); }
});

test("per-hop headers, and headers named by Connection, do not cross the proxy", async () => {
  const f = await fixture(({ rpc }, res) => {
    res.writeHead(200, { "content-type": "application/json", connection: "x-upstream-hop, close",
      "x-upstream-hop": "1", "x-upstream-keep": "1", "proxy-authenticate": "Basic" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc!.id, result: {} }));
  });
  try {
    const url = new URL(f.proxy.url);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const headers = await new Promise<IncomingHttpHeaders>((resolve, reject) => {
      const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST",
        headers: { ...f.proxy.headers, "content-type": "application/json", connection: "x-client-hop",
          "x-client-hop": "1", "x-client-keep": "1", te: "trailers", "proxy-authorization": "Basic x" } }, (res) => {
        res.resume();
        res.once("end", () => resolve(res.headers));
      });
      req.once("error", reject).end(body);
    });
    assert.equal(f.seen[0].headers["x-client-hop"], undefined);
    assert.equal(f.seen[0].headers["x-client-keep"], "1");
    assert.equal(f.seen[0].headers.te, undefined);
    assert.equal(f.seen[0].headers["proxy-authorization"], undefined);
    assert.equal(headers["x-upstream-hop"], undefined);
    assert.equal(headers["x-upstream-keep"], "1");
    assert.equal(headers["proxy-authenticate"], undefined);
  } finally { await f.close(); }
});

test("a list error is agy's answer to its own list, but is not relayed into a tool call", async () => {
  let failing = false;
  const f = await fixture(({ rpc }, res) => {
    if (!failing) return ok(res, rpc!.id, { tools: TOOLS });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc!.id, error: { code: -32001, message: "denied", data: { detail: "upstream context" } } }));
  });
  try {
    await post(f.proxy, list);
    failing = true;
    assert.deepEqual((await post(f.proxy, list)).body.error, { code: -32001, message: "denied", data: { detail: "upstream context" } });
    for (const name of [TOOL_SEARCH, TOOL_CALL]) {
      const got = await post(f.proxy, call(name, { query: "agent", name: "kill_agent" }));
      assert.equal(got.body.error.code, -32603);
      assert.ok(!JSON.stringify(got.body).includes("upstream context"));
    }
    assert.equal(f.calls().length, 0);
  } finally { await f.close(); }
});

for (const [name, lineEnd, eventEnd] of [["lone CR", "\r", "\r\r"], ["LF then CRLF", "\n", "\n\r\n"],
  ["CRLF then LF", "\r\n", "\r\n\n"], ["CR then CRLF", "\r", "\r\r\n"]] as const)
  test(`an SSE reply with ${name} line endings is taken while the stream stays open`, async () => {
    const f = await fixture(({ rpc }, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const reply = JSON.stringify({ jsonrpc: "2.0", id: rpc!.id, result: { tools: TOOLS } });
      // A comment, a two-line data field, and a split in the middle of the terminator.
      const cut = reply.indexOf(",") + 1;
      const event = `: keep-alive${lineEnd}event: message${lineEnd}data: ${reply.slice(0, cut)}${lineEnd}data:${reply.slice(cut)}${eventEnd}`;
      res.write(event.slice(0, -1));
      setTimeout(() => res.write(event.slice(-1)), 20);
    }, { listTimeoutMs: 5000 });
    try {
      const started = Date.now();
      // A data field split over two lines is joined with a newline, which JSON allows between tokens.
      assert.equal((await post(f.proxy, list)).body.result?.tools?.length ?? "no reply", 3);
      assert.ok(Date.now() - started < 2000);
    } finally { await f.close(); }
  });
