import { compareText } from "@covel/shared";
import { runnablePluginIds } from "../session/plugins.js";
function createSearchablePluginDataResolver(deps) {
  return async (sessionId) => {
    const session = await deps.store.getSession(sessionId);
    if (!session) return [];
    const active = new Set(
      runnablePluginIds(session.activePlugins, deps.registry)
    );
    const sources = [];
    for (const [pluginId, entry] of deps.registry.getAll()) {
      if (!active.has(pluginId) || entry.status === "error") continue;
      const data = entry.packageManifest?.plugin?.contributes?.data ?? {};
      for (const [namespace, declaration] of Object.entries(data)) {
        if (!declaration.search) continue;
        sources.push({
          pluginId,
          namespace,
          textField: declaration.search.text
        });
      }
    }
    return sources.sort(
      (a, b) => compareText(a.pluginId, b.pluginId) || compareText(a.namespace, b.namespace)
    );
  };
}
export {
  createSearchablePluginDataResolver
};
