import test from "node:test";
import assert from "node:assert/strict";
import { Watch, turnMetadata } from "../server/watch.ts";

const make = () => {
  const w = new Watch({startup: 1000, cancel: 50});
  w.startTurn("turn", 0);
  w.observe("out", {jsonrpc: "2.0", id: 1, method: "session/prompt", params: {sessionId: "s"}}, 0);
  return w;
};

test("late approval delivery cannot release a reused wire ID or its Stop target", () => {
  const w = make();
  const ask = {jsonrpc: "2.0", id: "p", method: "elicitation/create", params: {sessionId: "s"}} as const;
  const answer = {jsonrpc: "2.0", id: "p", result: {action: "decline"}} as const;
  assert.equal(w.beginApprovalResponse(ask), undefined);
  assert.equal(w.beginApprovalResponse(answer), undefined);
  w.observe("in", {...ask, method: "session/request_permission"}, 1);
  const stale = w.beginApprovalResponse({jsonrpc: "2.0", id: "p", result: {approved: true}})!;
  w.observe("in", ask, 2);
  const delivered = w.beginApprovalResponse(answer)!;
  w.observe("out", {jsonrpc: "2.0", method: "session/cancel", params: {sessionId: "s"}}, 3);
  w.observe("in", {jsonrpc: "2.0", id: 1, result: {stopReason: "cancelled"}}, 4);
  w.endTurn("turn", "canceled");
  stale(5);
  assert.equal(w.canContinue(), false);
  assert.deepEqual(w.check(52), {});
  assert.match(w.check(53).failure!, /cancel request/i);
  delivered(54);
  assert.equal(w.canContinue(), true);
  assert.deepEqual(w.check(100), {});
});

test("approval delivery, not queueing the reply, starts a fresh SSE quiet interval", () => {
  const w = new Watch({startup: 1000, cancel: 50, stall: 100});
  w.startTurn("turn", 0);
  w.observe("out", {jsonrpc: "2.0", id: 1, method: "session/prompt", params: {sessionId: "s"}}, 0);
  w.observe("in", {jsonrpc: "2.0", id: 0, method: "session/request_permission", params: {sessionId: "s"}}, 10);
  const delivered = w.beginApprovalResponse({jsonrpc: "2.0", id: 0, result: {approved: false}})!;
  assert.deepEqual(w.check(500), {});
  assert.equal(w.steerTarget("s"), undefined);
  delivered(501);
  assert.equal(w.steerTarget("s"), 1);
  assert.deepEqual(w.check(600), {});
  assert.deepEqual(w.check(601), {stall: "turn"});
});

function replayTools() {
  const w = new Watch({startup: 1000, cancel: 50, stall: 100});
  const child = "00000000-0000-0000-0000-000000000000:child";
  const tool = (toolCallId: string, status: string | undefined, at: number) =>
    w.observe("in", {jsonrpc: "2.0", method: "session/update", params: {sessionId: "s",
      update: {sessionUpdate: "tool_call_update", toolCallId, status}}}, at);
  w.observe("out", {jsonrpc: "2.0", id: 1, method: "session/load", params: {sessionId: "s"}}, 0);
  for (const id of ["active", "history", "done", "late", child]) tool(id, "pending", 1);
  tool("done", "completed", 2);
  tool("done", "in_progress", 3); // An echo within replay cannot undo a terminal.
  w.observe("in", {jsonrpc: "2.0", id: 1, result: {}}, 4);
  return {w, tool, child};
}

for (const status of ["pending", "in_progress"]) test(`only explicit live ${status} reactivates an unfinished replay tool for Stop`, () => {
  const {w, tool, child} = replayTools();
  tool("done", status, 5);
  tool("late", "failed", 6);
  tool("late", status, 7);
  tool(child, status, 8);
  tool("active", undefined, 9);
  assert.equal(w.canContinue(), true);
  assert.equal(w.requestStop(10), undefined);
  tool("active", status, 11);
  assert.equal(w.canContinue(), false);
  const token = w.requestStop(12);
  assert.notEqual(token, undefined);
  w.observe("out", {jsonrpc: "2.0", method: "session/cancel", params: {sessionId: "s"}}, 13);
  w.beginCancelWrite("s")();
  w.acknowledgeStop(token!);
  assert.deepEqual(w.check(62), {});
  assert.match(w.check(63).failure!, /cancel request/i);
  tool("active", "completed", 64);
  tool("active", status, 65);
  assert.equal(w.canContinue(), true);
  assert.deepEqual(w.check(200), {});
});

test("a live replay tool blocks stall recovery until a fresh quiet interval after completion", () => {
  const {w, tool} = replayTools();
  w.startTurn("turn", 5);
  w.observe("out", {jsonrpc: "2.0", id: 2, method: "session/prompt", params: {sessionId: "s"}}, 5);
  tool("active", "in_progress", 20);
  assert.deepEqual(w.check(300), {});
  tool("active", "completed", 301);
  tool("active", "pending", 350);
  assert.deepEqual(w.check(400), {});
  assert.deepEqual(w.check(401), {stall: "turn"});
});

for (const order of ["sdk-first", "write-first"]) test(`Stop needs SDK acknowledgement AND local cancel write: ${order}`, () => {
  const w = make(), token = w.requestStop(1)!;
  const written = w.beginCancelWrite("s");
  if (order === "sdk-first") w.acknowledgeStop(token);
  else written();
  assert.match(w.check(51).failure!, /stop request.*transmitting/i);
  if (order === "sdk-first") written();
  else w.acknowledgeStop(token);
  assert.deepEqual(w.check(1000), {});
  assert.equal(turnMetadata(w.turn!).canceled, true);
});

test("turn end and early SDK completion do not discharge a queued cancel", () => {
  const w = make(), token = w.requestStop(1)!;
  w.endTurn("turn");
  w.acknowledgeStop(token);
  assert.match(w.check(51).failure!, /stop request.*transmitting/i);
  w.beginCancelWrite("s")();
  assert.deepEqual(w.check(1000), {});
});

test("early SDK Stop completion cannot admit a continuation while cancel is queued", () => {
  const w = make(), token = w.requestStop(1)!;
  w.observe("in", {jsonrpc: "2.0", id: 1, result: {stopReason: "cancelled"}}, 2);
  w.endTurn("turn");
  w.acknowledgeStop(token);
  assert.equal(w.canContinue(), false);
  w.beginCancelWrite("s")();
  assert.equal(w.canContinue(), true);
});

test("a wrong-session or earlier cancel completion cannot satisfy a later Stop", () => {
  const w = make(), earlier = w.beginCancelWrite("s");
  const token = w.requestStop(1)!;
  earlier();
  w.beginCancelWrite("other")();
  w.acknowledgeStop(token);
  assert.match(w.check(51).failure!, /stop request/i);
  w.beginCancelWrite("s")();
  assert.deepEqual(w.check(1000), {});
});

test("coalesced Stops join an in-flight cancel and retain independent original deadlines", () => {
  const w = make(), first = w.requestStop(1)!;
  const written = w.beginCancelWrite("s");
  const second = w.requestStop(20)!;
  w.acknowledgeStop(first);
  w.acknowledgeStop(second);
  assert.match(w.check(51).failure!, /stop request/i);
  written();
  assert.deepEqual(w.check(1000), {});
});

test("coalesced Stop after the write finished can share an unacknowledged delivery", () => {
  const w = make(), first = w.requestStop(1)!;
  w.beginCancelWrite("s")();
  const second = w.requestStop(20)!;
  w.acknowledgeStop(second);
  assert.match(w.check(51).failure!, /stop request/i, "first SDK request is still pending");
  w.acknowledgeStop(first);
  assert.deepEqual(w.check(1000), {});
});

test("completed Stop does not give a fresh Stop credit for an old cancel", () => {
  const w = make(), first = w.requestStop(1)!;
  w.beginCancelWrite("s")();
  w.acknowledgeStop(first);
  const second = w.requestStop(20)!;
  w.acknowledgeStop(second);
  assert.match(w.check(70).failure!, /stop request/i);
  w.beginCancelWrite("s")();
  assert.deepEqual(w.check(1000), {});
});

test("rejected Stop rolls back only its own guard and cannot cancel a newer turn", () => {
  const w = make(), first = w.requestStop(1)!, second = w.requestStop(2)!;
  w.settleStop(second, true);
  const written = w.beginCancelWrite("s");
  w.startTurn("next", 3);
  const next = w.turn!;
  w.acknowledgeStop(first);
  written();
  assert.deepEqual(w.check(1000), {});
  assert.equal(turnMetadata(next).canceled, false);
});

test("late callback for an older turn cannot release a newer turn's Stop", () => {
  const w = make(), first = w.requestStop(1)!, oldWritten = w.beginCancelWrite("s");
  w.startTurn("next", 2);
  w.observe("out", {jsonrpc: "2.0", id: 2, method: "session/prompt", params: {sessionId: "s"}}, 2);
  const second = w.requestStop(3)!;
  w.acknowledgeStop(first);
  w.acknowledgeStop(second);
  oldWritten();
  assert.match(w.check(53).failure!, /stop request/i);
  w.beginCancelWrite("s")();
  assert.deepEqual(w.check(1000), {});
});

for (const order of ["ack-first", "write-first"]) test(`queued old cancel cannot credit a new turn whose prompt is still queued: ${order}`, () => {
  const w = make(), first = w.requestStop(1)!;
  // Cancel A is queued behind a blocked reply; unlike the late-callback test,
  // it has NOT entered the transport sink before B and Stop B are registered.
  w.observe("in", {jsonrpc: "2.0", id: 1, result: {stopReason: "end_turn"}}, 2);
  w.endTurn("turn");
  w.startTurn("next", 3);
  const next = w.turn!, second = w.requestStop(4)!;
  assert.equal(next.nativeSessionId, undefined, "B's prompt has not reached the wire");
  if (order === "ack-first") { w.acknowledgeStop(first); w.acknowledgeStop(second); }
  w.beginCancelWrite("s")(); // Old cancel A writes BEFORE prompt B.
  w.observe("out", {jsonrpc: "2.0", id: 2, method: "session/prompt", params: {sessionId: "s"}}, 5);
  if (order === "write-first") { w.acknowledgeStop(first); w.acknowledgeStop(second); }
  assert.equal(next.stopTokens.has(second), true);
  assert.equal(next.canceled, false, "no delivery credit from the old cancel");
  assert.deepEqual(w.check(53), {});
  assert.match(w.check(54).failure!, /stop request/i, "B retains its independent deadline");
  w.beginCancelWrite("s")(); // A real cancel AFTER B's prompt can settle B.
  assert.deepEqual(w.check(1000), {});
});

test("cancel after a new turn's wire prompt can cover that turn even if queued earlier", () => {
  const w = make(), first = w.requestStop(1)!;
  w.startTurn("next", 2);
  w.observe("out", {jsonrpc: "2.0", id: 2, method: "session/prompt", params: {sessionId: "s"}}, 3);
  const second = w.requestStop(4)!;
  w.acknowledgeStop(first); w.acknowledgeStop(second);
  w.beginCancelWrite("s")();
  assert.deepEqual(w.check(1000), {});
});

test("Stop after the turn ended still guards a blocked reply write", () => {
  const w = new Watch({startup: 1000, cancel: 50});
  assert.equal(w.requestStop(0), undefined);
  const seq = w.activity.writeStart(undefined, 1);
  const token = w.requestStop(2);
  assert.notEqual(token, undefined);
  w.acknowledgeStop(token!);
  w.activity.writeEnd(seq, true, 3); // Reply completion is not cancel delivery.
  assert.match(w.check(52).failure!, /stop request/i);
  w.beginCancelWrite("s")();
  assert.deepEqual(w.check(1000), {});
});

test("sleep rebases acknowledged-but-undelivered Stop without losing its guard", () => {
  const w = make(), token = w.requestStop(1)!;
  w.acknowledgeStop(token);
  w.resume(10_000, 2);
  assert.deepEqual(w.check(10_049), {});
  assert.match(w.check(10_050).failure!, /stop request/i);
});

test("transport disposal drops delivery bookkeeping; late completion is harmless", () => {
  const w = make(), token = w.requestStop(1)!, written = w.beginCancelWrite("s");
  w.acknowledgeStop(token);
  w.dispose();
  written();
  w.acknowledgeStop(token);
  assert.deepEqual(w.check(1000), {});
});

test("transmitted cancel waiting on CLI reply keeps the cancel-request reason before SDK interrupt settles", () => {
  const w = make(), token = w.requestStop(1)!;
  // SDK >=0.20 waits for the active prompt to settle before acknowledging session.interrupt.
  // Once session/cancel has been written and armed its wire deadline, the earlier transmit
  // deadline must not preempt the concrete cancel-request timeout.
  w.observe("out", {jsonrpc: "2.0", method: "session/cancel", params: {sessionId: "s"}}, 10);
  const written = w.beginCancelWrite("s");
  // Still blocked before the local write completes.
  assert.match(w.check(51).failure!, /stop request.*transmitting/i);
  written();
  assert.deepEqual(w.check(59), {});
  assert.match(w.check(60).failure!, /cancel request/i);
  // Once the prompt settles, an unacknowledged SDK Stop is bounded again.
  w.observe("in", {jsonrpc: "2.0", id: 1, result: {stopReason: "cancelled"}}, 60);
  assert.match(w.check(60).failure!, /stop request.*transmitting/i);
  w.acknowledgeStop(token);
  assert.deepEqual(w.check(1000), {});
});
