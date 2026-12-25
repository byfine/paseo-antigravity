## [Unreleased]

## [0.18.0] - 2026-12-25

### Removed

- Remove ACP crash auto-recovery, session reconstruction and the associated settings UI (#13). Existing `crash-recovery` documents are left untouched and ignored. After an unexpected CLI exit, review the reported cause and reopen a saved session manually in Paseo. The plugin never resends the original prompt.

### Fixed

- Reject same-ID session opens while an earlier open or close is pending, with or without the MCP proxy. Late close and failure events from the old transport no longer disrupt a reopened session or its wire steers.
- Settle each pending wire steer once if its transport exits or is replaced. Duplicate submissions share a pending receipt on the same transport. Provider shutdown releases callers without late receipts, and old transport diagnostics cannot overwrite a reopened session's failure.
- Preserve SDK replacement failure receipts delivered after `session.closed`.
- Reactivate unfinished history tools only on explicit live `pending` or `in_progress` updates so Stop and SSE stall recovery account for active work without reviving completed tools.
- Keep permission and form requests protected until their reply is successfully written to stdin. Late callbacks cannot release a newer request with the same JSON-RPC ID.
- Recognize system idle notices with a trailing response summary in local subagent tracking and Swarm Board (#34).
- Show the Swarm composer pill only for Swarm activity, not standalone subagents. Stopped or killed workers alone no longer keep it visible; waiting workers still show `Swarm · idle` (#33).

### Changed

- Request on-demand catalog refresh for default and custom providers (#31). Paseo `>=0.18.2` skips scheduled probes; cache misses, manual Refresh and detected executable changes can still trigger discovery. Paseo `0.17.3` keeps its existing schedule.
- Clarify session ownership and compatibility exit criteria. Local activity, Swarm Board and its composer integration, and SSE stall recovery are maintenance-only. SSE recovery remains opt-in and requires clean cancellation on the same healthy transport.

## [0.17.0] - 2026-12-23

### Added

- Add opt-in ACP crash auto-recovery (`crash-recovery` host setting, off by default, max reconnects `1–5`, default `2`) for persisted sessions after confirmed unexpected `agy acp` exit code `1` during an active turn (#13).
- Separate reconnect eligibility from automatic continuation eligibility: running tools, approved calls without a confirmed wire terminal (including idle restored approvals), and restored load-time approvals reconnect cleanly without automatic continuation so users can verify side effects first.
- Isolate reconnect generations via internal SDK session IDs, generation-scoped permission IDs, and anonymous fallback message ID prefixes while keeping the host session ID, native persistence, local-activity observer continuity, and Stop reachability intact.
- Add bilingual Settings UI for ACP crash auto-recovery with fail-closed store invalidation and document the full policy in `docs/crash-recovery.md`.

### Fixed

- Guarantee one `session.prompt_result` receipt per accepted wire steer when the CLI exits or its transport is replaced while the provider remains open.
- Preserve host-authorized permission modes across reconnects so ACP wire snapshots or legacy `auto_accept` settings cannot escalate into `full-access` without explicit host authorization.
- Preserve deferred-turn replacement `session.prompt_result` receipts across post-reconnect SDK session retirement.
- Distinguish unfinished replay tools that return to `pending`/`in_progress` after `session/load` from confirmed terminal tool echoes, and preserve SSE continuation turn ownership across rejected wire steers so SSE and crash recovery remain mutually exclusive.

## [0.16.1] - 2026-12-22

### Added

- Type-check both the client and server against Paseo SDKs `0.17.3` and `0.22.0`. Include all client TypeScript files in coverage.
- Support trusted Windows `.cmd` and `.bat` shims through the Job Object helper.

### Changed

- Release completed tool inputs and old turn references sooner while keeping pending approvals protected from retired-entry FIFO eviction. Idle local activity monitoring backs off to three seconds, and a disabled board waits for settings notifications once the disabled event is delivered.

### Fixed

- Recognize official Windows `agy.exe` launches for catalog sharing with case-insensitive path environment matching and fully qualified Windows path validation, and use `USERPROFILE` for quota identity when other home settings are empty.
- Recover abandoned helper locks and allow system directory aliases without following links inside the plugin cache.
- Retry failed `disabled` Swarm Board notifications before sleeping without a timer.
- Avoid splitting emoji when shortening Swarm Board prompts.
- Document all four plugin settings documents (including `local-activity`) across `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, and `README.md`.

### Security

- Verify the Windows helper and its SHA-256 sidecar before reuse. Reject ambiguous batch arguments containing `\"`.
- Update `i18next` in the isolated SDK test tree to `27.2.16` (Dependabot #1).

## [0.16.0] - 2026-12-22

### Added

- Added the Apache-2.0 license, engineering charter, architecture and listing checks, and release metadata validation. Both SDK suites now enforce coverage for every production file. Runtime behavior is unchanged.

## [0.15.1] - 2026-12-22

### Fixed

- Prevented known slash commands in chat-history summaries from being invoked. Hardened local activity monitoring across settings changes and improved the Swarm preview.

## [0.15.0] - 2026-12-21

### Added

- Added native wire steering on supported sessions, opt-in read-only local activity monitoring, native child sessions and the Swarm Board.

## [0.14.0] - 2026-12-19

### Added

- Added blocked-turn warnings, native task lists and subagent cards on supported hosts. Aligned ACP handling with Paseo 0.22.0 while retaining the 0.17.3 minimum.

## [0.13.1] - 2026-12-15

### Fixed

- The optional MCP proxy now decodes JSON strings into objects or arrays when the tool schema requires it. Approvals show the arguments that will be forwarded.

## [0.13.0] - 2026-12-12

### Fixed

- Resumed and imported sessions keep their stored system prompt. Prompt additions apply only to new sessions.

## [0.12.0] - 2026-12-12

### Changed

- Replaced the single custom provider slot with named providers discovered at startup. Each provider now owns its quota source and launch cache.

## [0.11.0] - 2026-12-10

### Changed

- Aligned permission modes and subagent tool visibility with Paseo. Unwrapped native `call_mcp_tool` calls around the optional Paseo proxy on `agy >=1.5.26`.

## [0.10.1] - 2026-12-09

### Fixed

- Preserved MCP tool identity in approvals and history, and suppressed false empty-turn warnings after a successful `/compact`.

## [0.10.0] - 2026-12-07

### Added

- Added an optional custom provider and diagnostics explaining why recovery is blocked.

### Changed

- Recovery no longer stops early solely because the preceding continuation made no progress.

## [0.9.0] - 2026-12-04

### Added

- Added an opt-in, session-scoped loopback proxy for lazy discovery of Paseo MCP tools.

## [0.8.0] - 2026-12-03

### Added

- Added Windows support using a Job Object to clean up the CLI and its descendants, including orphaned processes.

## [0.7.2] - 2026-12-03

### Fixed

- Restored inline `/` completion for skills that the CLI did not explicitly classify.

## [0.7.1] - 2026-12-01

### Added

- Enabled shared catalog discovery across workspaces for matching official CLI launches. Wrappers and unrecognized arguments retain per-target discovery.

## [0.7.0] - 2026-12-01

### Added

- Restored plan quota reporting through the official `agy -p /usage --output-format json` command with a live settings switch.

## [0.6.1] - 2026-11-30

### Fixed

- Protected pending native ACP questions from stall recovery and bounded Stop delivery when writes are blocked.

## [0.6.0] - 2026-11-28

### Changed

- Made SSE stall recovery opt-in, with configurable silence and retry limits (defaults: 300 seconds and three retries).

## [0.5.2] - 2026-11-28

### Changed

- Allowed up to three continuations with progress checks, exponential backoff and a notice when work resumes.

## [0.5.1] - 2026-11-28

### Fixed

- Prevented ordinary file and search results that mention background tasks from blocking recovery.

## [0.5.0] - 2026-11-28

### Added

- Added guarded cancellation and continuation for silent upstream SSE stalls without replaying the original prompt.

## [0.4.3] - 2026-11-27

### Changed

- Removed the upper Paseo version bound so the plugin can load on 0.18.0 and later. The minimum remains 0.17.3.

## [0.4.2] - 2026-11-27

### Changed

- Clarified how the plugin differs from Paseo’s built-in Antigravity ACP provider in the registry listing.

## [0.4.1] - 2026-11-26

### Fixed

- Used a monotonic clock for process cleanup, isolated session listings by working directory and improved request failure diagnostics.

## [0.4.0] - 2026-11-26

### Removed

- Removed headless plan quota queries to keep the integration ACP-only. Quota reporting returned in 0.7.0.

## [0.3.5] - 2026-11-26

### Fixed

- Distinguished sign-in and eligibility errors from CLI execution failures in quota reports without exposing raw output.

## [0.3.4] - 2026-11-25

### Fixed

- Bounded Stop delivery independently of the write queue and added content-free diagnostics for quiet turns.

## [0.3.3] - 2026-11-25

### Fixed

- Included pending approvals in Stop handling and stopped terminating long-running prompts solely because they were quiet.

## [0.3.2] - 2026-11-24

### Added

- Added notices for turns that end after tool results without a final assistant message, plus content-free turn diagnostics.

## [0.3.1] - 2026-11-24

### Changed

- Updated the marketplace description and added a PNG icon.

## [0.3.0] - 2026-11-24

### Changed

- Renamed Antigravity Plus to Better Paseo Antigravity. Improved session recovery, historical working directories and ACP output replay with `agy` 1.5.15.

## [0.2.2] - 2026-11-24

### Fixed

- Isolated cancellation deadlines, preserved unfinished background work and kept late history out of live tool state.

## [0.2.1] - 2026-11-24

### Added

- Initial Antigravity Plus release with ACP streaming, history replay and bounded process cleanup. This release is recorded in [VALIDATION.md](./VALIDATION.md#historical-021-validation-record) and has no Git tag.

[Unreleased]: https://github.com/robbin/paseo-antigravity/compare/v0.16.0...HEAD
[0.16.0]: https://github.com/robbin/paseo-antigravity/compare/v0.15.1...v0.16.0
[0.15.1]: https://github.com/robbin/paseo-antigravity/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/robbin/paseo-antigravity/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/robbin/paseo-antigravity/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/robbin/paseo-antigravity/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/robbin/paseo-antigravity/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/robbin/paseo-antigravity/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/robbin/paseo-antigravity/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/robbin/paseo-antigravity/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/robbin/paseo-antigravity/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/robbin/paseo-antigravity/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/robbin/paseo-antigravity/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/robbin/paseo-antigravity/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/robbin/paseo-antigravity/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/robbin/paseo-antigravity/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/robbin/paseo-antigravity/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/robbin/paseo-antigravity/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/robbin/paseo-antigravity/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/robbin/paseo-antigravity/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/robbin/paseo-antigravity/compare/v0.4.3...v0.5.0
[0.4.3]: https://github.com/robbin/paseo-antigravity/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/robbin/paseo-antigravity/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/robbin/paseo-antigravity/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/robbin/paseo-antigravity/compare/v0.3.5...v0.4.0
[0.3.5]: https://github.com/robbin/paseo-antigravity/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/robbin/paseo-antigravity/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/robbin/paseo-antigravity/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/robbin/paseo-antigravity/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/robbin/paseo-antigravity/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/robbin/paseo-antigravity/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/robbin/paseo-antigravity/compare/80dc2e4...v0.2.2
[0.2.1]: https://github.com/robbin/paseo-antigravity/commit/80dc2e4
