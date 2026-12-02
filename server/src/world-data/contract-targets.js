import { compareText } from "@covel/shared";
function resolveWorldDataTargets(target, deps, sourceId, diagnostics) {
  if (target.kind !== "contract-data") return [target];
  const receivers = [];
  let registered = false;
  for (const [pluginId, entry] of deps?.registry?.getAll() ?? []) {
    const data = entry.packageManifest?.plugin?.contributes?.data ?? {};
    for (const [namespace, declaration] of Object.entries(data)) {
      if (!declaration.accepts?.includes(target.contract)) continue;
      registered = true;
      if (entry.status === "error" || deps?.activePlugins && !deps.activePlugins.includes(pluginId))
        continue;
      receivers.push({
        kind: "plugin-data",
        pluginId,
        namespace,
        lorebook: target.lorebook
      });
    }
  }
  if (!registered || !receivers.length)
    diagnostics.push({
      level: registered || deps?.activePlugins !== void 0 ? "warning" : "error",
      sourceId,
      code: "receiver-missing",
      message: registered ? `No active receiver for data contract "${target.contract}"; contract writes skipped` : `No registered receiver for data contract "${target.contract}"; contract writes skipped`
    });
  return receivers.sort(
    (a, b) => compareText(a.pluginId, b.pluginId) || compareText(a.namespace, b.namespace)
  );
}
export {
  resolveWorldDataTargets
};
