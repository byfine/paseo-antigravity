import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

// Test-only equivalent of the host's public-SDK injection. Resolve before
// registering the hook so nested SDK package/peer resolution stays isolated.
// Install with: pnpm --dir tests/sdk-current install --frozen-lockfile --ignore-scripts
const sdk = createRequire(new URL("./package.json", import.meta.url));
const modules = new Map(["", "/client", "/client/ui", "/server", "/server/acp", "/server/provider", "/server/usage"].map(suffix => {
  const name = `@getpaseo/plugin${suffix}`;
  return [name, pathToFileURL(sdk.resolve(name)).href];
}));
registerHooks({resolve(specifier, context, nextResolve) {
  const url = modules.get(specifier);
  return url ? {shortCircuit: true, url} : nextResolve(specifier, context);
}});
