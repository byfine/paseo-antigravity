# TODO / Roadmap

## Product direction

Better Paseo Antigravity makes the official `agy acp` integration in Paseo easy to use, robust, stable, and faithful to native behavior. Prioritize streaming fidelity, tool-result presentation, session recovery, cancellation, and actionable error diagnostics.

Do not disable Antigravity's native capabilities or force its internal orchestration into Paseo's agent model. Improvements should adapt the ACP interface, not replace the agent's behavior.

## Active feature commitments

None. Evaluate concrete ACP integration defects and user-visible reliability improvements before adding new work; do not add features merely to fill the roadmap.

## Temporary compatibility layers

- **Paseo MCP lazy proxy** (opt-in, off by default): works around `agy acp` forcing session-injected MCP tools eager and silently dropping the largest ones ([google-antigravity/antigravity-cli#1530](https://github.com/google-antigravity/antigravity-cli/issues/1530)). Remove it, its settings and its meta-tool restoration once a fixed `agy` is the minimum supported version. Until then keep it scoped to Paseo's own injected server; do not grow it into a general MCP gateway.

## Plan-quota queries

Following Google Antigravity's December 1, 2026 Terms of Service update permitting unmodified official headless CLI usage, plan-quota reporting was restored in `v0.7.0` via `agy -p /usage --output-format json` (with a live plugin toggle, Paseo's 5-minute cache, and API key `no_quota` degradation). Do not add custom background polling loops, interactive scraping, or private-API fallbacks; switch to ACP-native quota reporting only if official ACP adds a supported quota capability.

## Explicitly out of scope

The only local session-file exception is `local-activity`: off by default, strictly read-only, and limited to `transcript.jsonl` and `.system_generated/swarm/` for this plugin's own local sessions and their native children. It supplies Paseo subsessions, the Swarm Board and the optional composer pill. Turning it off stops collection; re-enabling starts from current state and transcript ends, without replaying the gap.

The following remain prohibited:

- Reading or writing OS Keychain / Credential Manager entries or other stored credentials.
- Calling private internal APIs, including undocumented Google Cloud Code endpoints (`daily-cloudcode-pa.googleapis.com/v1internal`) or polling quota in the background.
- Reading private native session databases or depending on undocumented Paseo host modules for cosmetic enhancements.
- Disabling or forcibly rerouting Antigravity's native subagents.
