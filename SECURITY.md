# Security Policy

## Supported Versions

Security fixes apply to the latest released version of `better-paseo-antigravity` on the `main` branch.

## Reporting a Vulnerability

Please report security issues privately through [GitHub Private Vulnerability Reporting](https://github.com/robbin/paseo-antigravity/security/advisories/new) rather than opening a public issue.

Include a clear description of the impact, minimal reproduction steps, and the affected versions (`better-paseo-antigravity`, Paseo, `agy`, and OS). Never include live credentials, OAuth tokens, authorization URLs, or private session transcripts in reports.

## Scope & Trust Boundaries

Better Paseo Antigravity wraps the local official `agy` CLI over ACP inside Paseo's trusted plugin runtime:

- It reuses the host's existing `agy` login and never extracts OAuth tokens, reads private Antigravity SQLite databases, or calls undocumented upstream endpoints.
- The optional MCP lazy proxy binds strictly to loopback (`127.0.0.1`) with a per-session secret and keeps upstream credentials in memory only.
- Issues belonging to Google's `agy` CLI or Paseo's core daemon should be reported upstream.
