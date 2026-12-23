import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const sdkPackage = "tests/sdk-current/package.json";
const sdkNames = ["@getpaseo/plugin", "@getpaseo/client", "@getpaseo/protocol"];
const requiredFiles = [
  "package.json", sdkPackage, "paseo-plugin.json", "index.server.ts", "index.client.tsx",
  "LICENSE", "LICENSE-Paseo", "README.md", "OVERVIEW.md", "OVERVIEW.zh-CN.md",
  "VALIDATION.md", "AGENTS.md", "pnpm-lock.yaml", "tests/sdk-current/pnpm-lock.yaml",
];

function stableVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);
}

// Listing text, assets and overview examples are checked by tests/manifest.test.ts.
export function evaluateRelease(files, { tag } = {}) {
  const errors = [];
  for (const name of requiredFiles) {
    if (!files[name]?.trim()) errors.push(`${name}: missing, unreadable or empty`);
  }
  function metadata(name) {
    if (!files[name]?.trim()) return;
    try {
      const data = JSON.parse(files[name]);
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch {
      // Keep checking independent files and report all failures together.
    }
    errors.push(`${name}: expected a JSON object`);
  }

  const pkg = metadata("package.json");
  const manifest = metadata("paseo-plugin.json");
  const sdk = metadata(sdkPackage);
  if (tag !== undefined) {
    if (typeof tag !== "string" || !tag.startsWith("v") || !stableVersion(tag.slice(1))) {
      errors.push("--tag must have the form vX.Y.Z");
    } else if (pkg && tag.slice(1) !== pkg.version) {
      errors.push(`--tag ${tag} does not match package.json version ${pkg.version}`);
    }
  }
  if (pkg) {
    if (!stableVersion(pkg.version)) errors.push("package.json: expected a stable X.Y.Z version");
    if (pkg.license !== "Apache-2.0") errors.push("package.json: license must be Apache-2.0");
    if (manifest && (!pkg.name || pkg.name !== manifest.id)) {
      errors.push("package.json name must match paseo-plugin.json id");
    }
    if (typeof pkg.packageManager !== "string" || !pkg.packageManager.trim()) {
      errors.push("package.json: packageManager is required");
    } else if (sdk && pkg.packageManager !== sdk.packageManager) {
      errors.push(`${sdkPackage}: packageManager must match package.json`);
    }
    const heading = files["VALIDATION.md"]?.match(/^## +(\S*)/m);
    if (files["VALIDATION.md"]?.trim() && heading?.[1] !== pkg.version) {
      errors.push(`VALIDATION.md: first ## heading must start with version ${pkg.version}`);
    }
  }
  const versions = sdkNames.map(name => sdk?.devDependencies?.[name]);
  if (sdk) {
    for (const [i, name] of sdkNames.entries()) {
      if (!stableVersion(versions[i])) errors.push(`${sdkPackage}: ${name} must be pinned to X.Y.Z`);
    }
    if (new Set(versions).size !== 1) errors.push(`${sdkPackage}: Paseo SDK versions must match`);
  }
  return { errors, version: pkg?.version, sdkVersion: versions[0] };
}

export function checkRelease(root, options) {
  const files = {};
  for (const name of requiredFiles) {
    try {
      files[name] = readFileSync(join(root, name), "utf8");
    } catch {
      // An absent or unreadable file fails the same required-file check.
    }
  }
  return evaluateRelease(files, options);
}

function main(args) {
  if (args.length && (args.length !== 2 || args[0] !== "--tag")) {
    console.error("Usage: node scripts/check-release.mjs [--tag vX.Y.Z]");
    return 1;
  }
  const { errors, version, sdkVersion } = checkRelease(join(import.meta.dirname, ".."), { tag: args[1] });
  if (errors.length) {
    for (const error of errors) console.error(`[release] ${error}`);
    return 1;
  }
  console.log(`[release] v${version}: metadata and required files OK; current SDK ${sdkVersion}`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
