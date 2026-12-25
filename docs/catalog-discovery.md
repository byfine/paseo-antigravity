# Shared catalog discovery

## Problem and scope

Paseo discovers the model, mode and thinking-option catalog before a user opens an agent. The ACP SDK performs `session/new`, reads the configuration, selects each model to discover its thinking options, and closes the probe session. Official `agy` can persist this zero-step session even though no prompt was sent.

Without a `ProviderRegistration.getCatalogCacheKey`, Paseo uses a separate catalog for the global target and every known workspace target. In background-refresh mode this can repeat for every target every 30 minutes. Issue [#4](https://github.com/robbin/paseo-antigravity/issues/4) tracks the resulting empty conversations and cold starts.

The plugin now supplies a shared identity for ordinary official `agy acp` launches. Paseo owns the cache, single-flight discovery and refresh; the plugin adds no cache, timers, extra probes or cleanup jobs. Existing status checks, transport behavior and session working directories are unchanged.

## Workspace validation

Before looking up a key, including a warm hit or forced refresh, the callback checks every explicit workspace target. Its cwd must be an absolute path to an existing directory. `stat` follows directory symlinks. Empty or relative paths, deleted directories, regular files, dangling links and stat failures raise the same path-free error, even for wrappers. Returning `undefined` here would incorrectly let the host start per-target discovery.

Validation does not put cwd into the digest or evict a shared catalog. Recreating the directory allows cache reuse. Global targets and older hosts that omit scope keep the original behavior. Only an omitted catalog cwd selects the home launch directory; a sessions cwd remains a query filter, and session opens keep their original cwd.

## Identity and conservative fallback

`server/catalog-cache-key.ts` returns a versioned SHA-256 digest of:

- the resolved absolute executable path;
- the argument array, preserving order;
- every launch environment key and value, sorted by key using a locale-independent comparison.

Scope, workspace directory and `force` are deliberately not part of this shared identity. Paseo handles forced refresh separately. Environment variables are not reduced to an authentication-variable allowlist, so changes to proxy, account, configuration or future environment settings separate catalogs too. Raw values, credentials and paths are neither returned in the key nor logged by this helper. Computing the key does not read settings, credentials, databases or executable contents, and does not start a process.

Sharing is deliberately limited to this launch shape:

- Absolute executable path with basename `agy` (exact on POSIX; Windows accepts `agy` or `agy.exe` case-insensitively). Batch shims such as `agy.cmd` retain per-target discovery.
- First argument `acp`.
- Remaining arguments are bare `--disable-telemetry`, `--disable_telemetry`, `--stdio`, `--sandbox` or `--dangerously-skip-permissions` switches, or there are no remaining arguments.

The filename is a convention for the supported official CLI, not binary authentication. A custom wrapper renamed `agy` is outside this guarantee.

Missing launch information, relative executable paths, differently named binaries, wrapper/interpreter prefixes, unknown flags, custom agents, settings/data-directory overrides and even `--flag=true` forms all return `undefined`. Paseo then retains its original per-target discovery. Absolute custom path arguments also fall back: this first implementation intentionally does not parse arbitrary CLI arguments.

Known single-path environment overrides must be absolute when nonempty: `HOME`, `USERPROFILE`, XDG config/data/cache/state homes, `GEMINI_HOME`, `GEMINI_CLI_HOME`, `ANTIGRAVITY_HOME`, `GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_CONFIG`, and the certificate-file variables listed in the helper. If present, every entry of `PATH`, `SSL_CERT_DIR`, `XDG_CONFIG_DIRS` and `XDG_DATA_DIRS` must be absolute; relative or empty entries disable sharing. A trailing `PATH` separator (`:` on POSIX, `;` on Windows) therefore retains per-target discovery. On Windows, path variable names are checked case-insensitively. Both the executable and environment paths must include a drive root or UNC share; paths such as `\profiles\p` depend on the current drive. These guards cover known path overrides, not arbitrary wrapper semantics or every possible future CLI configuration mechanism.

The assumption that ordinary catalogs are directory-independent follows the current official CLI's user-level settings and Paseo 0.18.2's default ACP catalog sharing. Workspace commands, skills, rules and MCP tools are not catalog fields. They continue to load in actual sessions with the original workspace directory. A future CLI with workspace-local model/mode defaults requires re-evaluating this assumption.

## Refresh and limits

For equivalent supported launches, Paseo 0.18.2 refreshes the global catalog first and reuses its refreshed key for workspace warmups. A round that previously performed one discovery per target can perform one discovery total, including one status probe. A cold provider connection may have an additional initialization handshake, depending on the host SDK.

The plugin sets `catalogRefresh: "on_demand"` on both the default and configured custom registrations (typed locally via `CompatibleRegistration` so the `0.17.3` SDK baseline remains supported). On Paseo `>= 0.18.2`, this matches Paseo's built-in ACP providers: the host removes the provider from the 30-minute background refresh schedule and persists discovered catalogs on disk (`provider-catalogs.json`) with binary-fingerprint invalidation, preventing background zero-step probe sessions from accumulating for both official launches and custom wrappers. Older hosts (`0.17.3`) ignore the unknown field and retain shared-key background refresh. This does not affect other providers, the built-in Antigravity provider or independently started CLI processes.

Manual refresh still requests fresh discovery and updates targets sharing the key. Changes to command, arguments or environment yield a different identity. External account/settings changes do not change this pure launch identity; use Refresh (on Paseo `>= 0.18.2`, replacing the CLI binary at the same path invalidates the persisted cache via its binary fingerprint; on `0.17.3`, await the next background refresh). Paseo can retain the last successful catalog when a refresh fails. No settings-file mtime is used: startup may rewrite that file and cause a self-invalidating cache.

Historical conversations, logs and brain directories are not removed. Do not infer that every zero-step conversation was a catalog probe. Source changes do not update the loaded plugin until it is reloaded; the fix should be deployed separately after review.

## Verification

- `tests/catalog-cache-key.test.ts`: registration, equal targets, forced-refresh key stability, environment insertion order, distinct launch inputs, opaque digest, argument fallbacks and relative path environments.
- `tests/catalog-discovery.test.ts`: a small documented host-policy fixture drives the actual plugin and public ACP SDK against a disposable local mock executable. It verifies concurrent equivalent targets produce one `session/new`, each subsequent refresh adds only one, per-model thinking options remain intact, and fallback launches preserve both process cwd and wire cwd. It sends no model prompts.
- `tests/contribute.test.ts`: verifies the outer registration exposes the callback.
- Run `pnpm typecheck`, `pnpm test` and `pnpm test:current` for the baseline 0.17.3 and pinned 0.22.0 SDKs. The host-policy fixture is not a test of the full live Paseo daemon; no real model or account is used.

## Sources

- [Official CLI settings location](https://antigravity.google/docs/cli/using).
- [Public provider documentation](https://paseo.sh/docs/plugins/providers.md).
- [Paseo 0.18.2 provider snapshot manager](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/server/src/server/agent/provider-snapshot-manager.ts): `resolveCatalog` and `refreshAllTargets`.
- [Paseo 0.18.2 plugin provider runtime](https://github.com/getpaseo/paseo/blob/v0.18.2/packages/server/src/server/agent/plugin-provider.ts): resolved launch and cache-key forwarding.
- Local public SDK declarations in `@getpaseo/plugin/server/provider`; baseline `0.17.3` already exposes `getCatalogCacheKey`, while `0.18.2+` adds `catalogRefresh: "on_demand"` (which this plugin now sets explicitly on its outer registration to match Paseo's built-in ACP helper).
