import { loadPluginUiSpecs, pluginDeclarations } from "@covel/plugin-loader";
import { runnablePluginIds } from "../api/session/plugins.js";
const UI_SLOTS = ["right", "message"];
let specCache = /* @__PURE__ */ new WeakMap();
const subscribedRegistries = /* @__PURE__ */ new WeakSet();
function __resetUiSpecsCache() {
  specCache = /* @__PURE__ */ new WeakMap();
}
async function projectRegistryUiSpecs(registry) {
  const pluginSpecs = [];
  const diagnostics = [];
  for (const entry of registry.getAll().values()) {
    if (entry.status === "error" || !entry.rootPath) continue;
    const runtimes = [];
    for (const { manifest } of pluginDeclarations(entry)) {
      if (!manifest.ui) continue;
      const loaded = await loadPluginUiSpecs(
        entry.rootPath,
        entry.id,
        manifest.ui
      );
      for (const diagnostic of loaded.diagnostics) {
        console.warn(
          `[ui-specs] ${entry.id}: contributes.ui.${diagnostic.slot}: ${diagnostic.declaredPath} is not shown: ${diagnostic.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`
        );
        diagnostics.push({
          pluginId: entry.id,
          runtimeId: manifest.name,
          slot: diagnostic.slot,
          specIndex: diagnostic.specIndex,
          ...diagnostic.specId ? { specId: diagnostic.specId } : {},
          issues: diagnostic.issues.map((issue) => ({
            ...issue,
            code: "invalid"
          }))
        });
      }
      const slots = {};
      for (const slot of UI_SLOTS) {
        const specs = loaded.slots[slot];
        if (specs?.length) slots[slot] = specs;
      }
      if (Object.keys(slots).length > 0) {
        runtimes.push({ runtimeName: manifest.name, slots });
      }
    }
    if (runtimes.length > 0) {
      pluginSpecs.push({ pluginId: entry.id, runtimes });
    }
  }
  return { pluginSpecs, diagnostics };
}
async function loadValidatedSpecs(registry) {
  const cached = specCache.get(registry);
  if (cached) return cached;
  if (!subscribedRegistries.has(registry)) {
    registry.onChange((event) => {
      if (event.type === "plugin-registered") specCache.delete(registry);
    });
    subscribedRegistries.add(registry);
  }
  const value = projectRegistryUiSpecs(registry);
  specCache.set(registry, value);
  return value;
}
async function buildUiSpecsResponse(params) {
  const { sessionId, session: knownSession, registry, store } = params;
  const session = knownSession ?? (sessionId ? await store.getSession(sessionId) : void 0);
  const activeFilter = session ? new Set(runnablePluginIds(session.activePlugins ?? [], registry)) : void 0;
  const loaded = await loadValidatedSpecs(registry);
  const right = [];
  const message = [];
  for (const plugin of loaded.pluginSpecs) {
    if (activeFilter && !activeFilter.has(plugin.pluginId)) continue;
    for (const slot of UI_SLOTS) {
      const specs = plugin.runtimes.flatMap(
        (runtime) => runtime.slots[slot] ?? []
      );
      if (specs.length === 0) continue;
      const target = slot === "right" ? right : message;
      target.push({ pluginId: plugin.pluginId, specs });
    }
  }
  const diagnostics = loaded.diagnostics.filter(
    (diagnostic) => !activeFilter || activeFilter.has(diagnostic.pluginId)
  );
  return { right, message, diagnostics };
}
export {
  __resetUiSpecsCache,
  buildUiSpecsResponse
};
