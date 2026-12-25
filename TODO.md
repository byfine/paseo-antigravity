# TODO / Roadmap

## Product direction

Keep the official `agy acp` integration reliable in long Paseo sessions. Prioritize streaming fidelity, tool-result presentation, native history replay, predictable Stop, bounded cleanup and actionable diagnostics. Paseo and the CLI own session restoration and execution policy.

Do not disable Antigravity's native capabilities or force its internal orchestration into Paseo's agent model. Improvements should adapt the ACP interface, not replace the agent's behavior.

## Active feature commitments

None. Evaluate concrete ACP integration defects and user-visible reliability improvements before adding new work; do not add features merely to fill the roadmap.

## Maintenance-only modules

Fix existing defects, security issues, resource leaks and upstream format regressions only. Document the broken behavior and cover the fix with a regression test. No new product capabilities or configuration.

| Module | Maintain | Do not add or expand |
| --- | --- | --- |
| `local-activity` | Read-only access to verified local sessions and native children, bounded reads and prompt shutdown on disable | Data sources, monitored paths, remote or wrapped sessions, settings or subscriptions |
| Swarm Board and composer pill | Existing read-only panel and preview, redaction, isolation and subscription cleanup | Panels, composer controls, data sources, settings, subscriptions or agent orchestration |
| SSE stall recovery | Existing silence detection, safety checks, clean cancellation and bounded continuation on the same healthy transport | Triggers, settings, retry budget or scope; no reconnection, CLI restart or session reconstruction |

## Temporary compatibility layers

### Paseo MCP lazy proxy

At the supported floor (`agy 1.5.15`), eager loading can silently drop large session-injected MCP tools ([antigravity-cli#1530](https://github.com/google-antigravity/antigravity-cli/issues/1530)). Native lazy loading in `agy >= 1.5.26` still allows stringified nested arguments. Keep the proxy opt-in, off by default and limited to Paseo's injected server, never a general MCP gateway.

Remove the live proxy and its settings only when all four conditions hold:

1. The minimum supported `agy` reliably lazy-loads injected tools without losing large schemas.
2. Nested object and array arguments reach tools with the correct types without plugin correction.
3. Native MCP tool identity is preserved through execution, approval and history replay.
4. Both supported SDK suites and verification on the target host pass with the proxy removed.

At retirement, assess read-only decoding of historical tool names in `server/meta-tool-calls.ts` separately. Old recordings may still contain proxy wrappers even when live calls no longer need them.

### Native wire steer

At the supported Paseo SDK floor (`0.17.3`), SDK steering covers deferred turns but not an active native prompt. Retire the wire adapter when the public SDK at the supported floor can steer an active turn without canceling or replacing it, honors negotiated input and steer capabilities, and associates each timeline item and exactly one receipt with the correct message and turn. Verify equivalent behavior on both SDKs and the target host, including failure ordering, duplicate submissions and preservation of the original Stop deadline.

## Plan-quota queries

Following Google Antigravity's December 1, 2026 Terms of Service update permitting unmodified official headless CLI usage, plan-quota reporting was restored in `v0.7.0` via `agy -p /usage --output-format json` (with a live plugin toggle, Paseo's 5-minute cache, and API key `no_quota` degradation). Do not add custom background polling loops, interactive scraping, or private-API fallbacks; switch to ACP-native quota reporting only if official ACP adds a supported quota capability.

## Explicitly out of scope

The only local session-file exception is `local-activity`: off by default, strictly read-only, and limited to `transcript.jsonl` and `.system_generated/swarm/` for this plugin's own local sessions and their native children. It supplies Paseo subsessions, the Swarm Board and the optional composer pill. Turning it off stops collection; re-enabling starts from current state and transcript ends, without replaying the gap.

The following remain prohibited:

- Automatically restarting `agy acp`, reconnecting a failed runtime or reconstructing a session. Surface the cause and let the user reopen a saved session through Paseo.
- Maintaining a shadow session, an alternative session orchestrator or a queue to replay prompts.
- Rebuilding executable context from history, transcripts or private storage, including by populating a new session (#32).
- Inferring whether a tool's side effects took place or transparently continuing work across processes.
- Reading or writing OS Keychain / Credential Manager entries or other stored credentials.
- Calling private internal APIs, including undocumented Google Cloud Code endpoints (`daily-cloudcode-pa.googleapis.com/v1internal`) or polling quota in the background.
- Reading private native session databases or depending on undocumented Paseo host modules for cosmetic enhancements.
- Disabling or forcibly rerouting Antigravity's native subagents.
