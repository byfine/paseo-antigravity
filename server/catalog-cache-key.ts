import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, posix, win32 } from "node:path";
import type { ProviderLaunch, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { modeMetadataFingerprint } from "./vendor";

// Only the ordinary official CLI launch is known to have a cwd-independent
// model/mode catalog. Unknown flags, custom agents and wrappers keep per-target
// discovery; do not try to interpret arbitrary command lines or rewrite cwd.
const switches = new Set([
  "--disable-telemetry",
  "--disable_telemetry",
  "--stdio",
  "--sandbox",
  "--dangerously-skip-permissions",
]);
const pathVariables = new Set([
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "GEMINI_HOME", "GEMINI_CLI_HOME", "ANTIGRAVITY_HOME", "ANTIGRAVITY_APP_DATA_DIR",
  "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
]);
const pathListVariables = new Set(["PATH", "SSL_CERT_DIR", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS"]);
// win32.isAbsolute also accepts paths rooted on the current drive.
const windowsAbsolute = (path: string) => /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(path);

export const invalidCatalogCwd = "Catalog workspace directory is unavailable.";

/** A host-owned cache identity, not a second cache or an authentication check. */
export function createCatalogCacheKey(
  providerId = "better-paseo-antigravity",
  platform = process.platform,
): NonNullable<ProviderRegistration["getCatalogCacheKey"]> {
  return async (target) => {
    // Check even warm hits, forced refreshes and unshared wrapper launches.
    // stat follows valid directory symlinks. Never expose its path-bearing errors.
    if (target.scope === "workspace") {
      const { cwd } = target;
      if (typeof cwd !== "string" || !isAbsolute(cwd) ||
          !(await stat(cwd).catch(() => undefined))?.isDirectory())
        throw new Error(invalidCatalogCwd);
    }
    return catalogDigest(providerId, platform, target.launch);
  };
}

function catalogDigest(providerId: string, platform: NodeJS.Platform, launch?: ProviderLaunch): string | undefined {
  const windows = platform === "win32";
  const paths = windows ? win32 : posix;
  const absolute = windows ? windowsAbsolute : posix.isAbsolute;
  if (!launch || !absolute(launch.command) ||
      !(windows ? /^agy(?:\.exe)?$/i : /^agy$/).test(paths.basename(launch.command)) ||
      launch.args[0] !== "acp" || !launch.args.slice(1).every(arg => switches.has(arg)))
    return undefined;

  // Equal relative paths can refer to different files in different workspaces.
  // Empty single-path overrides use CLI/runtime defaults; path lists containing
  // empty or relative entries conservatively retain the old per-target behavior.
  const env = Object.entries(launch.env);
  for (const [name, value] of env) {
    const variable = windows ? name.toUpperCase() : name;
    if (pathVariables.has(variable) && value && !absolute(value)) return undefined;
    if (pathListVariables.has(variable) && value !== undefined &&
        value.split(paths.delimiter).some(part => !absolute(part)))
      return undefined;
  }

  // Include ALL env values (not an authentication-variable allowlist). Sort by
  // code unit rather than locale; preserve argv order. Never return/log raw
  // credentials, paths or arguments. No filesystem reads or CLI probes here.
  env.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const digest = createHash("sha256")
    .update(JSON.stringify([`${providerId}:catalog/v1`, modeMetadataFingerprint, launch.command, launch.args, env]))
    .digest("hex");
  return `v1:${digest}`;
}

// Keep the default provider namespace and callback; metadata changes invalidate its cache.
export const getCatalogCacheKey = createCatalogCacheKey();
