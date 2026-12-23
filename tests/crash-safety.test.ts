import test from "node:test";
import assert from "node:assert/strict";
import { crashEligibility, recordEvidence, type WatchCrashSnapshot } from "../server/crash-safety.ts";
import { JOB_SETUP_FAILED, JOB_START_FAILED } from "../server/windows-job.ts";

const active: WatchCrashSnapshot = {
  turnId: "turn", nativeSessionId: "native", openPrompts: 1,
  pendingApprovals: 0, openTools: 0, backgroundTasks: 0, approvedPendingOutcome: false,
  replaying: false, canceled: false, stopPending: false, responded: false, replaced: false,
  steerHandoff: false, steerPending: false,
};
const exit = { code: 1, signal: null };
const direct = recordEvidence({}, { kind: "exit" }, "exit");
const pipe = recordEvidence({}, { kind: "pipe", source: "stdin" }, "first pipe");

test("an unexpected, confirmed exit 1 is necessary, including after stdin failure", () => {
  assert.equal(crashEligibility({}, exit, false, active).candidate, false);
  for (const failure of [direct, pipe]) {
    assert.equal(crashEligibility(failure, exit, false, active).autoContinue, true);
    assert.equal(crashEligibility(failure, exit, true, active).candidate, false);
    for (const info of [undefined, { code: null, signal: "SIGTERM" }, { code: 1, signal: "SIGKILL" },
      ...[0, 2, JOB_SETUP_FAILED, JOB_START_FAILED].map(code => ({ code, signal: null }))])
      assert.equal(crashEligibility(failure, info, false, active).candidate, false);
  }
});

test("vetoes survive subsequent exit and pipe evidence without replacing the original diagnosis", () => {
  for (const kind of ["auth", "protocol", "watchdog", "spawn", "cleanup"] as const) {
    const veto = recordEvidence(pipe, { kind }, "later");
    const last = recordEvidence(recordEvidence(veto, { kind: "exit" }, "exit"), { kind: "pipe", source: "stdin" }, "pipe");
    const result = crashEligibility(last, exit, false, active);
    assert.equal(result.failureKind, "pipe");
    assert.equal(result.failureMessage, "first pipe");
    assert.equal(result.candidate, false);
    assert.equal(result.reconnect, false);
    assert.equal(result.autoContinue, false);
  }
  for (const source of ["sync", "steer", "stdout"] as const) {
    const veto = recordEvidence(direct, { kind: "pipe", source }, "write");
    assert.equal(crashEligibility(veto, exit, false, active).candidate, false);
  }
});

test("reconnect and continuation are distinct, and a pipe drain can only tighten either gate", () => {
  for (const patch of [{ openTools: 1 }, { approvedPendingOutcome: true }]) {
    const unsafe = { ...active, ...patch };
    for (const [first, final] of [[active, unsafe], [unsafe, active]]) {
      const result = crashEligibility(pipe, exit, false, first, final);
      assert.equal(result.reconnect, true);
      assert.equal(result.autoContinue, false);
    }
  }
  for (const patch of [
    { turnId: undefined }, { nativeSessionId: "" }, { openPrompts: 0 }, { openPrompts: 2 },
    { pendingApprovals: 1 }, { backgroundTasks: 1 }, { replaying: true }, { canceled: true },
    { stopPending: true }, { responded: true }, { replaced: true }, { steerHandoff: true }, { steerPending: true },
  ]) {
    const unsafe = { ...active, ...patch };
    for (const [first, final] of [[active, unsafe], [unsafe, active], [unsafe, unsafe]]) {
      const result = crashEligibility(pipe, exit, false, first, final);
      assert.equal(result.candidate, true);
      assert.equal(result.reconnect, false);
      assert.equal(result.autoContinue, false);
    }
  }
  for (const patch of [{ turnId: "next" }, { nativeSessionId: "another" }])
    assert.equal(crashEligibility(pipe, exit, false, active, { ...active, ...patch }).reconnect, false);
});
