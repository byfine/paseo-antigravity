# AGENTS.md

Engineering charter for Better Paseo Antigravity (`better-paseo-antigravity`).

## Product boundary

Limit the plugin to protocol adaptation, bounded cleanup and actionable diagnostics.
Preserve native streaming, history, tool identity, approvals and predictable Stop.
Paseo and the official CLI own session creation, persistence, restoration, orchestration
and execution policy.

- Never replace the agent, redirect its children, migrate sessions, or maintain a
  shadow session or alternative orchestration layer.
- Never add runtime reconnect/reconstruction controllers, prompt replay queues, or
  executable context rebuilding from private storage or seeded sessions (e.g. #32).
- Keep upstream failures observable. After a CLI exit, only an explicit user action
  through public Paseo SDK capabilities may restore a saved session.
- Never build a login service, model gateway, billing client or private history browser,
  or bypass account eligibility, provider limits or user permission decisions.

## Scope discipline

Default to doing less. Prefer deleting code, fixing root causes, or waiting for upstream
over adding new layers.

- No new settings, UI surfaces (screens, panels, pills, controls), background loops,
  runtime dependencies, or top-level `server/` / `client/` modules without explicit approval.
- Never use "off by default" to justify an out-of-scope or high-complexity feature;
  disabled features still burden core paths and future SDK upgrades.
- Upstream gaps belong upstream. When `agy` or the Paseo SDK lacks a capability, track
  it upstream instead of emulating it here, unless it fixes a severe daily reliability
  bug with a small, local, reversible adapter that documents its upstream gap, lowest
  affected version and exit criteria.
- Pause and confirm design before implementing if a change adds a new multi-state
  lifecycle controller, adds cross-session routing/remapping in `server/provider.ts`,
  or adds more than ~150 net lines of production code.

## Threat model

Paseo plugins are trusted, unsandboxed code (server has daemon file/process/network
access; client runs in the Paseo app; configured wrappers can see session data and
launch env). Treat wire frames, tool payloads, file contents and paths as untrusted
input. Validate ownership before access, bound resource use, handle symlinks, partial
writes, disconnects and late events explicitly, and never let a stale session, timer
or subscription affect another session or host.

## Ten non-negotiable rules

1. Use only public Paseo SDK exports, negotiated ACP capabilities and the unmodified
   official `agy` CLI contract. Keep the minimum supported SDK working via feature
   detection. Keep protocol stdout clean and preserve the user's launch environment.
   Never grow a temporary compatibility layer into an independent platform.
2. Never read credentials, token stores, private session databases or inboxes. Leave
   sign-in to the CLI. Never log or persist injected authorization headers. Keep the
   optional Paseo MCP proxy off by default, on loopback and scoped to one session.
3. Plan quota is on by default. Use only `agy -p /usage --output-format json` on the
   correct provider launch; never fall back to another account. Fail closed on invalid
   settings; disabling must cancel outstanding queries and prevent new ones.
4. `local-activity` is off by default and read-only, limited to `transcript.jsonl` and
   `.system_generated/swarm/` under verified local session roots owned by this provider
   and its native children (exclude remote and wrapped sessions). Stop on disable; do
   not replay gaps or couple ACP/wire steer to monitoring. Local activity, Swarm Board
   and its composer pill are maintenance-only (defects, security, leaks, upstream format
   regressions only; no new sources, settings, panels, subscriptions or controls).
5. SSE stall recovery is off by default and independent of quiet diagnostics. Protect
   replay, approvals, tools and unfinished background work; continue only after clean
   cancellation on a healthy transport with bounded retries; never resend the original
   prompt. Maintenance-only (no new triggers, settings, retry budgets or scope; never
   revive a dead transport, restart the CLI or reconstruct a session).
6. Keep diagnostics content-free. Allowlist scalar state, timing and failure codes;
   never dump prompts, reasoning, transcripts, tool arguments/results, sensitive paths,
   auth URLs, environment values or raw stderr. Preserve the actionable cause.
7. Keep `index.server.ts` and `index.client.tsx` as the only composition roots.
   `server/` and `client/` never import each other; `shared/` may import only itself,
   `@getpaseo/plugin` and `zod`. No cycles, entry back-imports or production imports
   from tests or scripts (including type-only, lazy and re-export edges).
8. Use React Native and public client APIs in the UI (no HTML, DOM globals/libs,
   `className`, `onClick`, Node built-ins or server SDK). Keep React, React Native and
   client SDK imports out of `server/`; keep filesystem and process access server-side.
9. Default tests are offline (fixtures, temporary roots, local stand-ins; never live
   accounts, user data or a running daemon). Live checks, installation, reload, host
   configuration, deployment and release each require separate explicit approval.
10. Test failure paths and assert observable behavior. Never delete error branches,
    weaken assertions, lower thresholds or skip failing tests to meet coverage targets.

## Documentation ownership

| File | Responsibility |
| --- | --- |
| `README.md` | Setup, behavior, privacy, troubleshooting and development commands |
| `OVERVIEW.md`, `OVERVIEW.zh-CN.md` | Matching registry listings; no installation commands |
| `paseo-plugin.json` | Identity, localized listing metadata, assets and compatibility floor |
| `docs/catalog-discovery.md` | Catalog sharing, launch identity and isolation fallbacks |
| `docs/sse-stall-recovery.md` | Current recovery policy, safety gates and SDK contracts |
| `docs/acp-stall-recovery.md` | Historical design only; not current recovery policy |
| `VALIDATION.md` | Evidence, tested versions and remaining manual checks |
| `TODO.md` | Product direction, maintenance-only list and compatibility exit criteria |

Keep English and Chinese listings and UI messages in sync. Update the owning document
when behavior changes. Distinguish fixture evidence from actual host or device results.

## Before delivery

- For maintenance-only module changes, identify the broken existing behavior, add a
  regression test and explain why no capability or setting is added.
- Report net production LOC delta (`server/`, `client/`, `shared/`, entry files) and
  list any new files, settings, UI surfaces or dependencies.
- Use Node 24 and the pinned pnpm with frozen lockfiles (`pnpm install --frozen-lockfile`
  and `pnpm --dir tests/sdk-current install --frozen-lockfile --ignore-scripts`).
- Run `pnpm check`, `pnpm check:release` (or `--tag vX.Y.Z` before tagging; creates no
  tag) and `git diff --check` from the repo root.
- Review the full diff and `git status`. Report failures, skips and unverified platforms
  explicitly. Do not deploy or publish as part of verification.
