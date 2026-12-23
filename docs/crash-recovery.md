# ACP crash auto-recovery (Issue #13)

This is an opt-in way to reopen the same saved Antigravity session after the CLI exits unexpectedly during a turn. It does not restart Paseo, migrate a session, retry a failed command or resend a user prompt. A silent but connected CLI has a [separate SSE recovery policy](./sse-stall-recovery.md).

## Settings and operator decisions

In Settings → Plugins → Better Paseo Antigravity, enable ACP crash auto-recovery **before opening the session**. The default and named providers share one host-scoped `crash-recovery` document (version 1). It stores only `enabled` (default `false`) and `maxReconnects` (integer `1–5`, default `2`). The switch saves immediately; save the limit explicitly. Resetting the limit keeps the switch unchanged. A conflicting draft retains its original revision; reload to discard it and see the host value.

The provider waits up to two seconds for the initial read. Until a valid setting arrives, recovery is off. A newer subscription update, including an invalid document, wins over a delayed read. Invalid settings disable recovery, discard the recovery copy and abort pending recovery. Resetting an invalid document restores the disabled defaults. Re-enabling cannot reconstruct an earlier open or revive a canceled recovery.

| Timeline notice | What to do |
| --- | --- |
| `antigravity-crash-reconnecting` | Wait for the result, press Stop to abandon the reconnect, or send one new ordinary message to take over. |
| `antigravity-crash-continuing` | The session passed the first post-load check. A final check still runs before sending the continuation. |
| `antigravity-crash-manual` | The session is open but no automatic continuation was accepted or safe. Verify files, command results, external effects and pending approvals. A message you explicitly queued can still run. |
| `antigravity-crash-failed` | Recovery could not finish safely. Check the original failure and reopen manually. Do not assume the previous action failed. |

## Two separate safety decisions

`server/transport.ts` freezes a content-free `Watch` snapshot at the first failure, before SDK cleanup can mark interrupted tools terminal. `server/crash-safety.ts` retains the first safe diagnostic but accumulates vetoes. Draining final output may add a reason to stop; it cannot erase uncertainty present at the first failure.

1. **May the plugin reconnect?** Only an unexpected `exit` with code `1` and no signal qualifies. An asynchronous stdin `pipe` failure may arrive first, but requires the same confirmed exit. Missing exit evidence, code `0`, other codes, signals, intentional close, stdout errors, synchronous write failures and wire-steer write failures do not qualify. `auth`, `protocol`, `watchdog`, `spawn` (including Windows helper startup/setup failures) and `cleanup` evidence veto recovery, even if it arrives later. Error text is not a classifier.
2. **May the plugin continue work?** A valid reconnect is necessary but insufficient. An open foreground tool or an approved call without a real terminal result means reconnect only. Reopening, receiving an approval or seeing a synthetic SDK tool failure cannot prove a command finished. Verify the outcome manually.

The original open must request `config.persist === true`, negotiate `session.persistence` and receive `session.opened` for a core, non-child session with a nonempty native ID in persistence. A prefilled Watch ID is not proof. The initial open must be ready and a committed configuration available to reopen.

| Evidence at failure | Reconnect | Automatic continuation |
| --- | --- | --- |
| One active, unanswered native prompt, no conflicting work | Eligible | Only after successful validation |
| Foreground tool running or approved outcome unknown, otherwise eligible | Eligible | No |
| Pending permission or form, observed unfinished background work (including daemon, cron, subagent or swarm) | No | No |
| Replay, idle or deferred work without an active native prompt, response already received, Stop, cancellation, replacement, pending steer or handoff | No | No |
| Pending host mutation or SSE recovery already owns the turn | No | No |

A configuration snapshot is not a permission grant. Full access and other nonstandard or elevated modes must match the initial host mode on a confirmed open or an explicit host mode change acknowledged by `request.completed`. Native `current_mode_update` cannot grant Full access, even if the CLI uses the same ID as the SDK. A mismatch invalidates the previous grant. An unauthorized mode or an ambiguous legacy `auto_accept: true` stops recovery before opening a new process.

Permission responses are two-phase: capture the exact session, wire request and approval instance before writing; release only after a successful write callback on the same live transport. An approval granted between turns still belongs to its native session. Only a matching live wire tool status of `completed` or `failed` resolves it, even if the SDK retired the row earlier. Without a tool ID it stays unresolved until transport teardown. Question answers are not tool completions.

## Lifecycle, Stop and budget

`server/crash-recovery.ts` owns one lifecycle operation per logical session:

- `active → detecting`: pair `session.runtime_failed` with `session.turn(failed)` in either order for the same generation, transport and active turn, within 1.5 seconds. A lone failed turn, normal close, idle SDK retirement or an unmatched pair does not trigger recovery. Ineligible failures pass through.
- `closing → backoff`: retire the old SDK session and drain its transport and proxy before waiting. The close deadline is 8 seconds. Backoff is `2s → 4s → 8s → 16s → 30s`. A new ordinary message can cut the wait short and displaces automatic continuation.
- `opening → validating`: charge one attempt immediately before reopening. The 100-second open budget includes proxy startup. Wait for SDK readiness, not just admission. Reject a foreign native session or working directory, or an unusable transport. Changed capabilities, settings, model, thinking option, mode, unattended status or permission tier (including Full access) block automatic continuation. Restored approvals and questions also block it. Release buffered live events in order; the buffer is bounded at 256 events and 16 MiB.
- `continuing → active`: check again after notices and event delivery for Stop, changed settings, incoming work, approvals and transport health. If safe, send a new visible prompt to verify prior results, finish only unfinished work and ask before uncertain side effects. Otherwise leave the restored session available for manual use. A rejected continuation is not blindly retried.
- `aborting → terminal`: invalidate queued work and release owned resources. Abort cleanup has its own 8-second deadline. If ownership or cleanup cannot be confirmed, quarantine the logical session rather than opening another runtime. A failed reopen never starts nested retries. Each provider connection keeps at most 1,024 terminal host records and 1,024 orphan SDK IDs, evicting the oldest entries first. These records contain no open configuration.

An accepted new ordinary user turn gets a fresh budget. A crash during automatic continuation spends the original chain's remaining attempts; steer does not reset it. Normal completion ends the chain. Limits are checked again before reopening.

The old turn stays running in Paseo during takeover so Stop can still reach the provider. Its terminal event is emitted once:

| Outcome | Host-visible sequence |
| --- | --- |
| Validated reopen | Buffered live events, old turn `canceled`, then a new SDK turn if safe or a manual warning. No duplicate host open. |
| Stop during recovery | Old turn `canceled`, `request.completed` for interrupt, then error-free `session.closed` after bounded cleanup. |
| Reconnect failure or disable during takeover | Old turn `failed` with the safe cause, failure notice, then error-free `session.closed`. No second runtime failure for that takeover. |
| Host close | End the old turn, clean up, emit one `session.closed`, acknowledge pending close requests in order. |

**Session-level continuation only:** these are two real SDK turns. A caller waiting for the original turn, including orchestration consumers of `turn_canceled`, can return on cancellation. It does not transparently wait for the new turn. Anti-duplication instructions cannot guarantee exactly-once side effects or discover background work that ACP never reported.

## Identity, input and feature interactions

- **Session and history:** generation zero uses the host session ID. Each reopen gets a unique internal SDK ID under a random connection prefix. Host identity and native persistence stay unchanged. Late events are routed only to their generation; a late orphan `session.ready` closes only that SDK ID. Anonymous SDK message IDs get a generation prefix to avoid snapshot collisions. Native message IDs, tool IDs and user client message IDs stay intact.
- **Reopen configuration:** `server/session-reopen.ts` rebuilds the open from the pre-proxy input and latest committed `session.config`. It converts selected descriptors to values for `settings` and `providerOptions`, drops removed thinking selections and uses `history: "skip"`. The native load still runs. History is not replayed to the host; real post-load config, commands, approvals and timeline updates are preserved. An unfinished history tool explicitly reported as `pending` or `in_progress` after load becomes live and blocks continuation. Echoes of terminal rows stay retired.
- **Input:** Stop and close take priority. At most one ordinary prompt and eight queued configuration changes are held. Apply changes in order and wait for their actual receipts before dispatching the prompt. Failed configuration aborts recovery. New steers fail immediately; they never become ordinary prompts. In-flight wire steers get one receipt per accepted client message while the provider remains open. An SDK replacement failure can follow `session.closed` during deferred retirement. Its unique SDK session and client message IDs route that receipt once, without reactivating the old session. At most 4,096 outstanding remapped host prompt receipts are retained per connection; excess submissions are refused.
- **Approvals:** only current-generation permission IDs can be answered. The plugin forwards public SDK questions without manufacturing answers. SDK `0.22.0` can decline an `elicitation/create` during load without an active turn; even then the wire observation blocks automatic continuation.
- **SSE:** the two controllers do not compete. A crash during SSE cancel or its continuation does not start crash recovery; crash takeover does not start an SSE chain. New input cancels the SSE retry plan, but a rejected steer does not release the active SSE continuation turn. Its ownership ends with that turn, runtime failure or session closure. Internal receipts are consumed by their owner. Quiet diagnostics remain independent.
- **MCP lazy proxy:** close the old listener, then reevaluate current host settings from the original unmodified open. Never reuse a dead proxy address. Cancel an in-flight startup on abort; dispose late listeners.
- **Local activity:** retain the observer and registry for the same provider, native session, working directory and application data root. Ignore stale transport callbacks. Skipping history must not create replay links. Monitoring is optional and grants no recovery eligibility.

## Privacy and evidence

Only an opted-in persistent open gets an in-memory recovery copy. It can include environment values, system instructions, MCP configuration and authorization headers. The plugin never writes this copy to disk or logs it. Disable, initial open failure, normal close, abandonment and provider shutdown release it. Orphan tracking holds IDs only. `[antigravity:crash-recovery]` records only phase, generation and attempt, never prompts, reasoning, tool contents, approval answers, paths, credentials, raw configuration or stderr. Recovery uses public SDK operations and the official CLI, not private history files or direct model traffic.

Offline fixtures cover both pinned SDKs, transport evidence, approval races, history, generation isolation, proxy and observer lifecycle, settings and the rendered component tree. See [validation](../VALIDATION.md) for results. Real daemon and account behavior, desktop/mobile controls, orchestration callers and Windows process-tree cleanup still need separate verification.
