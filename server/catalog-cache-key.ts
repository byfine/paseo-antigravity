import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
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

export const invalidCatalogCwd = "Catalog workspace directory is unavailable.";

function isOfficialCommand(command: string, isWindows: boolean): boolean {
  const pathOps = isWindows ? path.win32 : path.posix;
  if (!pathOps.isAbsolute(command)) return false;
  const base = pathOps.basename(command);
  if (!isWindows) return base === "agy";
  const lower = base.toLowerCase();
  return lower === "agy" || lower === "agy.exe";
}

export function computeCatalogCacheKey(
  launch: ProviderLaunch | undefined,
  platform: NodeJS.Platform = process.platform,
  providerId = "better-paseo-antigravity",
): string | undefined {
  const isWindows = platform === "win32";
  const pathOps = isWindows ? path.win32 : path.posix;
  if (!launch || !isOfficialCommand(launch.command, isWindows) ||
      launch.args[0] !== "acp" || !launch.args.slice(1).every(arg => switches.has(arg)))
    return undefined;

  // Equal relative paths can refer to different files in different workspaces.
  // Empty single-path overrides use CLI/runtime defaults; path lists containing
  // empty or relative entries conservatively retain the old per-target behavior.
  // Windows environment variable names are matched case-insensitively (e.g. Path vs PATH).
  for (const [rawName, value] of Object.entries(launch.env)) {
    const name = isWindows ? rawName.toUpperCase() : rawName;
    if (pathVariables.has(name) && value && !pathOps.isAbsolute(value))
      return undefined;
    if (pathListVariables.has(name) && value !== undefined &&
        value.split(pathOps.delimiter).some(part => !pathOps.isAbsolute(part)))
      return undefined;
  }

  // Include ALL env values (not an authentication-variable allowlist). Sort by
  // code unit rather than locale; preserve argv order. Never return/log raw
  // credentials, paths or arguments. No filesystem reads or CLI probes here.
  const env = Object.entries(launch.env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const digest = createHash("sha256")
    .update(JSON.stringify([`${providerId}:catalog/v1`, modeMetadataFingerprint, launch.command, launch.args, env]))
    .digest("hex");
  return `v1:${digest}`;
}

/** A host-owned cache identity, not a second cache or an authentication check. */
export function createCatalogCacheKey(
  providerId = "better-paseo-antigravity",
): NonNullable<ProviderRegistration["getCatalogCacheKey"]> {
  return async (target) => {
    // Check even warm hits, forced refreshes and unshared wrapper launches.
    // stat follows valid directory symlinks. Never expose its path-bearing errors.
    if (target.scope === "workspace") {
      const { cwd } = target;
      if (typeof cwd !== "string" || !path.isAbsolute(cwd) ||
          !(await stat(cwd).catch(() => undefined))?.isDirectory())
        throw new Error(invalidCatalogCwd);
    }
    return computeCatalogCacheKey(target.launch, process.platform, providerId);
  };
}

// Keep the default provider namespace and callback; metadata changes invalidate its cache.
export const getCatalogCacheKey = createCatalogCacheKey();
