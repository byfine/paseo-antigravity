import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  localActivitySettings,
  mcpLazyProxySettings,
  stallRecoverySettings,
  usageQuotaSettings,
} from "./shared/settings";
import { swarmWatch } from "./shared/swarm";
import {
  createLocalActivitySettingsStore,
  createMcpProxySettingsStore,
  createRecoverySettingsStore,
  createUsageSettingsStore,
} from "./server/settings-store";
import { provider } from "./server/provider";
import { configuredProviders, CUSTOM_PREFIX, DEFAULT_PROVIDER_ID } from "./server/provider-config";
import { SessionRegistry } from "./server/session-registry";
import { createSwarmWatchHandler } from "./server/swarm-subscription";
import { Usage } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  const settingsStore = createRecoverySettingsStore(server.registerSettings(stallRecoverySettings));
  const usageSettingsStore = createUsageSettingsStore(server.registerSettings(usageQuotaSettings));
  const mcpProxyStore = createMcpProxySettingsStore(server.registerSettings(mcpLazyProxySettings));
  const localActivityStore = createLocalActivitySettingsStore(
    server.registerSettings(localActivitySettings),
  );
  const sessionRegistry = new SessionRegistry();
  const usages: Usage[] = [];

  if (typeof server.handle === "function") {
    server.handle(
      swarmWatch,
      createSwarmWatchHandler({
        registry: sessionRegistry,
        isEnabled: () => localActivityStore.get().enabled,
        onEnabledChange: listener => localActivityStore.onChange(listener),
      }),
    );
  }

  for (const [id, label] of configuredProviders()) {
    const custom = id !== DEFAULT_PROVIDER_ID;
    const registration = provider({
      id,
      label: label ?? (custom ? `Better Paseo Antigravity (${id.slice(CUSTOM_PREFIX.length)})` : undefined),
      settingsStore,
      mcpProxyStore,
      localActivityStore,
      sessionRegistry,
      ...(custom && {
        description: "Configured Antigravity CLI wrapper, ACP proxy or profile.",
        requiresConfiguration: true,
      }),
    });
    server.registerProvider(registration);
    // Paseo strips launch from other providers' usage sources. Isolate the
    // launch cache per owner too, while sharing the host-wide kill switch.
    const usage = new Usage({ settingsStore: usageSettingsStore });
    usages.push(usage);
    server.registerUsageSource(usage.registration(registration));
  }

  return () => {
    for (const usage of usages) usage.dispose();
    sessionRegistry.clear();
    settingsStore.dispose();
    usageSettingsStore.dispose();
    mcpProxyStore.dispose();
    localActivityStore.dispose();
  };
}
