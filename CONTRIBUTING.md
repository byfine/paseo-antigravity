# Contributing to Better Paseo Antigravity

Thank you for contributing to Better Paseo Antigravity (`robbin/paseo-antigravity`).

## Engineering Principles

Please read [AGENTS.md](./AGENTS.md) before making changes:

- Keep the plugin stability-first and aligned with the official `agy acp` / `agy -p /usage` CLI contract.
- Do not read private Antigravity databases, extract OAuth tokens, or call undocumented endpoints.
- Keep offline tests deterministic without hitting live accounts or models; never touch a live Paseo daemon or user profile during tests.
- Keep `LICENSE` (Apache-2.0) and upstream attribution in `LICENSE-Paseo` intact.

## Development Setup

Use Node.js 24 and the `pnpm` version pinned in `package.json`:

```bash
pnpm install --frozen-lockfile
pnpm --dir tests/sdk-current install --frozen-lockfile --ignore-scripts
```

## Verification Before Opening a PR

Run all offline checks locally:

```bash
pnpm check
pnpm check:release
git diff --check
```

`pnpm check` verifies TypeScript types and dual-SDK coverage (`0.17.3` baseline and `0.22.0` pinned SDK) with the per-file coverage floor enforced across all source files. If you update user-facing plugin metadata or overview docs, verify `OVERVIEW.md` and `OVERVIEW.zh-CN.md` stay in sync and pass `tests/manifest.test.ts`.

## Pull Requests

- Keep PRs focused on one bug fix or improvement.
- Include targeted regression tests for transport, cancellation, recovery, or proxy edge cases.
- Update [VALIDATION.md](./VALIDATION.md) when cutting a release or changing verified host/CLI coverage.
