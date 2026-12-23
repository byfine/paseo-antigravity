export type FailureKind = "exit" | "pipe" | "auth" | "protocol" | "spawn" | "watchdog" | "cleanup";
export type FailureEvidence =
  | { kind: "pipe"; source: "stdin" | "stdout" | "sync" | "steer" }
  | { kind: Exclude<FailureKind, "pipe"> };

export interface FailureState {
  readonly failureKind?: FailureKind;
  readonly failureMessage?: string;
  readonly vetoed?: boolean;
}

/** Diagnostics are first-writer-wins; disqualifying evidence is cumulative. */
export function recordEvidence(state: FailureState, evidence: FailureEvidence, message: string): FailureState {
  return {
    failureKind: state.failureKind ?? evidence.kind,
    failureMessage: state.failureMessage ?? message,
    vetoed: state.vetoed || !(evidence.kind === "exit" ||
      (evidence.kind === "pipe" && evidence.source === "stdin")),
  };
}

export interface WatchCrashSnapshot {
  readonly turnId?: string;
  readonly nativeSessionId?: string;
  readonly openPrompts: number;
  readonly pendingApprovals: number;
  readonly openTools: number;
  readonly backgroundTasks: number;
  readonly approvedPendingOutcome: boolean;
  readonly replaying: boolean;
  readonly canceled: boolean;
  readonly stopPending: boolean;
  readonly responded: boolean;
  readonly replaced: boolean;
  readonly steerHandoff: boolean;
  readonly steerPending: boolean;
}

/** Only transport/watch prerequisites. Host persistence and lifecycle checks are separate. */
export function crashEligibility(
  failure: FailureState,
  exit: { code: number | null; signal: string | null } | undefined,
  intentionalClose: boolean,
  snapshot: WatchCrashSnapshot,
  drained: WatchCrashSnapshot = snapshot,
) {
  const candidate = !intentionalClose && !failure.vetoed &&
    (failure.failureKind === "exit" || failure.failureKind === "pipe") &&
    exit?.code === 1 && exit.signal === null;
  // A broken stdin can precede final stdout replies. Draining may add a veto,
  // never erase work that was still unresolved at the first failure.
  const reconnect = candidate && !!snapshot.turnId && !!snapshot.nativeSessionId &&
    drained.turnId === snapshot.turnId && drained.nativeSessionId === snapshot.nativeSessionId &&
    [snapshot, drained].every(s => s.openPrompts === 1 && s.pendingApprovals === 0 && s.backgroundTasks === 0 &&
      !s.replaying && !s.canceled && !s.stopPending && !s.responded && !s.replaced && !s.steerHandoff && !s.steerPending);
  return {
    ...failure, intentionalClose, candidate, snapshot, reconnect,
    autoContinue: reconnect && [snapshot, drained].every(s => s.openTools === 0 && !s.approvedPendingOutcome),
  } as const;
}
