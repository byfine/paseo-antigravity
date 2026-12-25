# AGENTS.md

Engineering charter for Better Paseo Antigravity (`better-paseo-antigravity`).

## Product boundary

Limit the plugin to protocol adaptation, bounded cleanup and actionable diagnostics.
Preserve native streaming, history, tool identity, approvals and predictable Stop.
Paseo and the official CLI own session creation, persistence, restoration, orchestration
and execution policy.

- Do not replace the agent, redirect its children, migrate sessions or maintain a
  shadow session or alternative orchestration layer.
- No runtime reconnect or reconstruction controllers, prompt replay queues, or
  rebuilding executable context from private storage or by seeding a new session
  with history (including proposals like #32).
- Keep upstream failures observable. After a CLI exit, only an explicit user action
  through public Paseo SDK capabilities may restore a saved session.
- Do not build a login service, model gateway, billing client or private history browser.
- Do not bypass account eligibility, provider limits or user permission decisions.
- Keep the minimum supported Paseo SDK working; feature-detect newer capabilities.

## Threat model

Paseo plugins are trusted, unsandboxed code. The server runs with the daemon user's
file, process and network access; the client runs inside the Paseo app. A configured
wrapper can see session data and the launch environment. Only use trusted wrappers.

Treat wire frames, tool payloads, file contents and paths as untrusted input, not
permission to act. Validate ownership before access. Bound resource use and handle
malformed data, symlinks, partial writes, disconnects and late events explicitly.
Never let a stale session, timer or subscription affect a different session or host.

## Ten non-negotiable rules

1. Use only public Paseo SDK exports, negotiated ACP capabilities and the unmodified
   official `agy` CLI contract. No host internals, private endpoints or direct model
   traffic. Keep protocol stdout clean and preserve the user's launch environment.
   Document each temporary compatibility layer's upstream gap, lowest affected
   supported version and exit criteria. Never turn it into a standalone platform.
2. Never read credentials, token stores, private session databases or inboxes. Leave
   sign-in to the CLI. Never log or persist injected authorization headers. Keep the
   optional Paseo MCP proxy off by default, on loopback and scoped to one session.
3. Plan quota is on by default. Use only `agy -p /usage --output-format json` on the
   correct provider launch. Never fall back to another account. Fail closed on invalid
   settings; disabling must cancel outstanding queries and prevent new ones.
4. `local-activity` is off by default and read-only. Limit reads to `transcript.jsonl`
   and `.system_generated/swarm/` under verified local session roots owned by this
   provider and its native children. Exclude remote and wrapped sessions. Stop on
   disable; do not replay the gap or depend on monitoring for ACP or wire steer.
   Local activity, Swarm Board and its composer integration are maintenance-only:
   fix defects, security issues, leaks and upstream format regressions. No new data
   sources, settings, panels, subscriptions or orchestration capabilities.
5. SSE stall recovery is off by default and independent of quiet diagnostics. Protect
   replay, approvals, tools and unfinished background work. Only continue after clean
   cancellation on a healthy transport, with bounded retries. Stop, new input, disable
   or disconnect invalidates pending work. Never resend the original prompt.
   Maintenance-only: do not expand triggers, settings, retry budgets or scope.
   Never revive a dead transport, restart the CLI or reconstruct a session.
6. Keep diagnostics content-free. Allowlist scalar state, timing and failure codes;
   never dump prompts, reasoning, transcripts, tool arguments/results, sensitive paths,
   auth URLs, environment values or raw stderr. Preserve the actionable cause.
7. Keep `index.server.ts` and `index.client.tsx` as the only composition roots.
   `server/` and `client/` never import each other. `shared/` may depend only on
   itself, `@getpaseo/plugin` and `zod`. No cycles, entry back-imports or production
   imports from tests or scripts, including type-only, lazy and re-export edges.
8. Use React Native and public client APIs in the UI. No HTML, DOM globals or libs,
   `className`, `onClick`, Node built-ins or server SDK. Keep React, React Native and
   client SDK imports out of the server. Keep filesystem and process access server-side.
9. Default tests are offline: use fixtures, temporary roots and local stand-ins, never
   live accounts, user data or a running daemon. Live checks, installation, reload,
   host configuration, deployment and release each require separate explicit approval.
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
| `TODO.md` | Product direction and outstanding work |

Keep English and Chinese listings and UI messages in sync. Update the owning document
when behavior changes. Distinguish fixture evidence from actual host or device results.

## Before delivery

- For any maintenance-only module change, identify the broken existing behavior,
  include a regression test and explain why the fix adds no capability or setting.
- Use Node 24 and the pinned pnpm. Prepare both SDK trees with frozen lockfiles:
  `pnpm install --frozen-lockfile` and
  `pnpm --dir tests/sdk-current install --frozen-lockfile --ignore-scripts`.
- Run focused regressions during development, then run from the repository root:

  ```sh
  pnpm check
  pnpm check:release
  git diff --check
  ```

- `pnpm check` runs type checking and both SDK coverage suites. Before tagging, verify
  the proposed version with `pnpm check:release --tag vX.Y.Z`; this creates no tag.
- Review the diff and `git status`, including new files. Report failures, skips and
  unverified platforms explicitly. Do not deploy or publish as part of verification.
