import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderConnection, ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { provider } from "../../server/provider.ts";

// The first probe never replies. A real cancellation must reap its child
// without taking down the interactive session on the same connection.
const fixture = `
const fs = require("node:fs");
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const m = JSON.parse(line), reply = result => console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result}));
  if (m.method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{}}}});
  if (m.method === "session/list" || m.method === "session/new") {
    if (!process.env.INTERACTIVE && !fs.existsSync(process.env.MARKER)) {
      fs.writeFileSync(process.env.MARKER, String(process.pid));
      return;
    }
    reply(m.method === "session/list" ? {sessions:[]} : {sessionId:"native",configOptions:[]});
  }
  if (m.method === "session/close") reply({});
});`;

async function wait(predicate: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail("SDK cancellation fixture timed out");
}

for (const type of ["catalog", "sessions"] as const)
test(`SDK deadline: cancel hung ${type}, reuse its ID and keep Stop independent`, { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "cancel-probe-"));
  const marker = join(root, "pid");
  let c: ProviderConnection | undefined;
  t.after(async () => { await c?.close(); rmSync(root, { recursive: true, force: true }); });
  c = await provider({ checkVersion: async () => "1.5.20" }).connect({
    versions: [1], capabilities: ["request.cancel", "session.list", "prompt.message"],
    launch: { command: process.execPath, args: ["-e", fixture], env: { MARKER: marker } },
  });
  assert.ok(c.capabilities.includes("request.cancel"));
  const events: ProviderEvent[] = [];
  c.onEvent(e => events.push(e));
  const cancel = (requestId: string) => c!.send({ type: "request.cancel", requestId } as unknown as ProviderInput);
  await c.send({ type: "session.open", sessionId: "s", requestId: "open", history: "skip",
    config: { cwd: root, env: { INTERACTIVE: "yes" }, settings: {}, mcpServers: {}, persist: true } });
  await cancel("open");
  await wait(() => events.some(e => e.type === "session.ready"));
  const probe = { type, requestId: "probe", cwd: root };
  await c.send(probe);
  await wait(() => existsSync(marker) && !!readFileSync(marker, "utf8"));
  const pid = Number(readFileSync(marker, "utf8"));
  await assert.rejects(c.send(probe), /already in use/);
  const stop = { type: "session.interrupt", requestId: "stop", sessionId: "s" } as const;
  await Promise.all([c.send(stop), cancel("stop"), cancel("probe"), cancel("probe")]);
  await c.send(probe);
  await wait(() => events.some(e => e.type === type) &&
    events.some(e => e.type === "request.completed" && e.requestId === "stop"));
  await cancel("probe");
  await wait(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  });
  assert.deepEqual(events.filter(e => "requestId" in e && e.requestId === "probe").map(e => e.type), [type]);
  assert.ok(!events.some(e => e.type === "session.runtime_failed" || e.type === "session.closed"));
});
