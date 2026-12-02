import { applyPendingPackageUpdates } from "../install/package-updates.js";
import { assertHostVersionInRange } from "../../../lib/app-version.js";
import { resolveSessionPluginSet } from "../session/plugins.js";
import path from "node:path";
import {
  contractReferenceDiagnostics,
  createPluginRegistry,
  discoverPluginsMulti,
  loadPluginDefinition,
  loadPluginEntryDefinition,
  loadPluginSummary,
  pluginDeclarations
} from "@covel/plugin-loader";
function publicPluginError(message, rootPath) {
  if (!rootPath) return message;
  return message.split(rootPath).join("<plugin>");
}
async function discoverAndRegisterPlugins(config) {
  const registry = createPluginRegistry({
    eventBus: config.eventBus,
    resolveSessionSet: (confirmed, entries) => resolveSessionPluginSet(confirmed, entries).active
  });
  const pluginsDirs = config.pluginsDirs && config.pluginsDirs.length > 0 ? config.pluginsDirs : [config.pluginsDir];
  for (const directory of pluginsDirs.slice(1)) {
    await applyPendingPackageUpdates(directory);
  }
  const discoveries = await discoverPluginsMulti(
    pluginsDirs,
    (id, kept, skipped) => {
      console.warn(
        `[bootstrap] Plugin id collision: "${id}" \u2014 keeping ${kept}, ignoring ${skipped}`
      );
    }
  );
  const discoveryMap = /* @__PURE__ */ new Map();
  const failedDiscoveryMap = /* @__PURE__ */ new Map();
  const manifestCache = /* @__PURE__ */ new Map();
  for (const discovery of discoveries) {
    try {
      const definition = await loadPluginDefinition(discovery);
      assertHostVersionInRange(
        `Plugin ${discovery.id}`,
        definition.packageManifest.plugin.covel
      );
      await loadPluginEntryDefinition(
        discovery,
        pluginDeclarations(definition),
        definition.manifests
      );
      const { packageManifest, manifests } = definition;
      const summary = {
        ...await loadPluginSummary(discovery, void 0, definition),
        runtimeCount: manifests.length
      };
      for (const parsed of manifests) {
        if (parsed.manifest.pluginId !== discovery.id) {
          throw new Error(
            `plugin identity mismatch: frontmatter name root "${parsed.manifest.pluginId}" does not match the plugin directory name "${discovery.id}" \u2014 rename one to match; the plugin was not registered`
          );
        }
      }
      discoveryMap.set(discovery.id, discovery);
      manifestCache.set(discovery.id, manifests);
      registry.register({
        id: discovery.id,
        summary,
        rootPath: discovery.rootPath,
        runtimeManifestPaths: Object.fromEntries(
          // A runtime left out at load has no record, so pair by source path.
          manifests.map((parsed) => [
            parsed.manifest.name,
            path.resolve(parsed.sourcePath)
          ])
        ),
        packageManifest,
        manifests,
        messages: definition.messages,
        languages: definition.languages,
        disabledRuntimes: definition.disabledRuntimes,
        ignoredFields: definition.ignoredFields,
        loadedRuntimes: /* @__PURE__ */ new Map(),
        status: "registered",
        ...discovery.source ? { source: discovery.source } : {}
      });
    } catch (err) {
      discoveryMap.delete(discovery.id);
      manifestCache.delete(discovery.id);
      failedDiscoveryMap.set(discovery.id, discovery);
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[bootstrap] Failed to load plugin ${discovery.id}:`,
        message
      );
      registry.register({
        id: discovery.id,
        summary: {
          id: discovery.id,
          name: discovery.id,
          description: "",
          kind: "plugin",
          runtimeCount: 0
        },
        loadedRuntimes: /* @__PURE__ */ new Map(),
        status: "error",
        error: publicPluginError(message, discovery.rootPath),
        ...discovery.source ? { source: discovery.source } : {}
      });
    }
  }
  for (const message of contractReferenceDiagnostics(
    registry.getAll().values()
  ))
    console.warn(`[bootstrap] ${message}`);
  return { registry, discoveryMap, failedDiscoveryMap, manifestCache };
}
export {
  discoverAndRegisterPlugins,
  publicPluginError
};
