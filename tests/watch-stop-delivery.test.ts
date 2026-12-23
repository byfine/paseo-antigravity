import test from "node:test";
import assert from "node:assert/strict";
import { Watch, turnMetadata } from "../server/watch.ts";

const make = () => {
  const w = new Watch({startup: 1000, cancel: 50});
  w.startTurn("turn", 0);
  w.observe("out", {jsonrpc: "2.0", id: 1, method: "session/prompt", params: {sessionId: "s"}}, 0);
  return w;
};

const permission = (id: string, toolCallId: string, sessionId = "s") => ({
  jsonrpc: "2.0" as const, id, method: "session/request_permission", params: {
    sessionId, toolCall: { toolCallId, name: "run_command", rawInput: { command: "PRIVATE" } },
    options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_always" }],
  },
});
const selected = (id: string, optionId = "yes") => ({
  jsonrpc: "2.0" as const, id, result: { outcome: { outcome: "selected", optionId } },
});
const toolUpdate = (toolCallId: string, status: string, sessionId = "s") => ({
  jsonrpc: "2.0" as const, method: "session/update", params: {
    sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, status },
  },
});

test("approval commits are instance-bound across ID reuse, even for elicitation and cancel targets", () => {
  const w = make();
  const ask = { jsonrpc: "2.0" as const, id: "p", method: "elicitation/create", params: { sessionId: "s" } };
  assert.equal(w.beginApprovalResponse(ask), undefined);
  assert.equal(w.beginApprovalResponse(selected("missing")), undefined);
  w.observe("in", permission("p", "old"), 1);
  const stale = w.beginApprovalResponse(selected("p"))!;
  w.observe("in", ask, 2);
  const commit = w.beginApprovalResponse({ jsonrpc: "2.0", id: "p", result: { action: "accept" } })!;
  w.observe("out", {jsonrpc: "2.0", method: "session/cancel", params: {sessionId: "s"}}, 3);
  w.observe("in", { jsonrpc: "2.0", id: 1, result: { stopReason: "cancelled" } }, 4);
  stale(5);
  assert.equal(w.crashSnapshot().pendingApprovals, 1);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
  assert.match(w.cancelFailure(53)!, /cancel request/);
  commit(54);
  assert.equal(w.cancelFailure(55), undefined);
  assert.equal(w.crashSnapshot().pendingApprovals, 0);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
  w.observe("in", permission("p", "next"), 56);
  commit(57);
  assert.equal(w.crashSnapshot().pendingApprovals, 1);
  w.observe("out", selected("p", "no"), 58);
  assert.equal(w.crashSnapshot().pendingApprovals, 0);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
});

test("approved run_command stays unsafe without a tool row or after a synthetic SDK terminal", () => {
  const w = make();
  w.observe("in", permission("p", "PRIVATE-A"), 1);
  const commit = w.beginApprovalResponse(selected("p"))!;
  const before = w.crashSnapshot();
  assert.ok(Object.isFrozen(before));
  assert.equal(before.pendingApprovals, 1);
  assert.equal(before.approvedPendingOutcome, false);
  commit(2);
  const after = w.crashSnapshot();
  assert.equal(after.pendingApprovals, 0);
  assert.equal(after.approvedPendingOutcome, true);
  assert.equal(after.openTools, 0);
  assert.doesNotMatch(JSON.stringify([before, after]), /PRIVATE|command|yes/);
  w.observe("in", toolUpdate("PRIVATE-A", "completed", "other"), 3);
  w.observe("in", toolUpdate("PRIVATE-A", "in_progress"), 4);
  assert.equal(w.crashSnapshot().openTools, 1);
  w.finishTool("s", "PRIVATE-A", 5);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  w.endTurn("turn");
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  w.observe("in", toolUpdate("PRIVATE-A", "completed"), 6);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
  assert.equal(before.pendingApprovals, 1);
  assert.equal(after.approvedPendingOutcome, true);
});

test("only matching live wire outcomes clear each approval, including when a reply beats write completion", () => {
  const w = make();
  for (const id of ["one", "two", "three"]) w.observe("in", permission(id, id), 1);
  w.observe("out", selected("one"), 2);
  w.observe("out", { jsonrpc: "2.0", id: "two", result: { approved: true } }, 2);
  const commit = w.beginApprovalResponse(selected("three"))!;
  w.observe("in", toolUpdate("three", "completed"), 3);
  commit(4);
  w.observe("in", toolUpdate("one", "failed"), 5);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  w.observe("in", toolUpdate("two", "completed"), 6);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
  w.observe("in", permission("p", "old"), 7);
  const stale = w.beginApprovalResponse(selected("p"))!;
  w.startTurn("next", 8);
  stale(9);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  w.observe("in", toolUpdate("old", "failed"), 10);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
});

test("a restored approval follows the native session across turns until a real terminal", () => {
  const w = new Watch();
  w.observe("out", { jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s" } }, 0);
  w.observe("in", permission("p", "restored"), 1);
  w.observe("in", { jsonrpc: "2.0", id: 1, result: {} }, 2);
  w.startTurn("live", 3);
  w.observe("out", { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s" } }, 4);
  w.beginApprovalResponse(selected("p"))!();
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  w.startTurn("next", 6);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  w.observe("in", toolUpdate("restored", "completed"), 7);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
});

test("idle restored approvals survive replay, unrelated terminals and missing tool IDs", () => {
  const w = new Watch();
  w.observe("out", { jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s" } }, 0);
  w.observe("in", permission("a", "job"), 1);
  w.observe("out", selected("a"), 2);
  w.observe("in", toolUpdate("job", "completed"), 3); // replay is not a live outcome
  w.observe("in", { jsonrpc: "2.0", id: 1, result: {} }, 4);
  assert.equal(w.crashSnapshot().pendingApprovals, 0);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  assert.equal(w.canContinue("crash"), false);
  w.observe("in", toolUpdate("job", "cancelled"), 5);
  w.observe("in", toolUpdate("job", "completed", "other"), 6);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
  w.observe("in", toolUpdate("job", "failed"), 7);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, false);
  assert.equal(w.canContinue("crash"), true);
  const missing = permission("b", "unused");
  w.observe("in", { ...missing, params: { ...missing.params, toolCall: {} } }, 8);
  w.observe("out", selected("b"), 9);
  w.observe("in", toolUpdate("unused", "completed"), 10);
  w.startTurn("new", 11);
  assert.equal(w.crashSnapshot().approvedPendingOutcome, true);
});

for (const status of ["pending", "in_progress"]) test(`only explicit live ${status} revives unfinished replay tools`, () => {
  const w = new Watch();
  w.observe("out", { jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s" } }, 0);
  for (const id of ["active", "retired", "historical"]) w.observe("in", toolUpdate(id, "pending"), 1);
  w.observe("in", toolUpdate("retired", "completed"), 2);
  w.observe("in", { jsonrpc: "2.0", id: 1, result: {} }, 3);
  w.observe("in", toolUpdate("retired", status), 4);
  w.observe("in", toolUpdate("historical", "completed"), 5);
  w.observe("in", toolUpdate("historical", status), 6);
  assert.equal(w.canContinue(), true);
  w.observe("in", toolUpdate("active", status), 7);
  assert.equal(w.crashSnapshot().openTools, 1);
  assert.equal(w.canContinue(), false);
  w.observe("in", toolUpdate("active", "completed"), 8);
  w.observe("in", toolUpdate("active", status), 9);
  assert.equal(w.canContinue(), true);
});

test("snapshot tracks replay approvals, background work, handoff, Stop and prompt response separately", () => {
  const w = make();
  assert.ok(w.handoffPrompt("s", 1, 2, 1));
  assert.equal(w.crashSnapshot().steerHandoff, true);
  w.observe("out", {jsonrpc: "2.0", id: 3, method: "session/load", params: {sessionId: "other"}}, 2);
  w.observe("in", permission("p", "restored", "other"), 3);
  w.observe("in", { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s",
    update: { sessionUpdate: "tool_call", name: "run_command", toolCallId: "daemon", rawInput: { IsDaemon: true } } } }, 4);
  w.requestStop(5);
  const snap = w.crashSnapshot();
  assert.equal(snap.replaying, true);
  assert.equal(snap.pendingApprovals, 1);
  assert.equal(snap.backgroundTasks, 1);
  assert.equal(snap.openTools, 0);
  assert.equal(snap.stopPending, true);
  assert.equal(snap.canceled, false);
  assert.equal(snap.responded, false);
  w.observe("out", {jsonrpc: "2.0", method: "session/cancel", params: {sessionId: "s"}}, 6);
  w.observe("in", {jsonrpc: "2.0", id: 2, result: {stopReason: "cancelled"}}, 7);
  assert.equal(w.crashSnapshot().canceled, true);
  assert.equal(w.crashSnapshot().responded, true);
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
