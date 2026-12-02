import fs from "node:fs/promises";
import path from "node:path";
import {
  createPluginRegistry,
  loadPluginDefinition,
  loadPluginEntryDefinition,
  loadPluginSummary,
  pluginDeclarations
} from "@covel/plugin-loader";
import { assertHostVersionInRange } from "../../../lib/app-version.js";
async function preparePluginReload(previous, entries) {
  const runtimes = path.join(previous.rootPath, "runtimes");
  const runtimeDirs = await fs.readdir(runtimes, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return void 0;
    throw error;
  });
  const pluginMdPaths = [];
  if (runtimeDirs) {
    for (const entry2 of runtimeDirs) {
      if (!entry2.isDirectory()) continue;
      const directory = path.join(runtimes, entry2.name);
      const misnamedManifest = await fs.stat(path.join(directory, "PLUGIN.md")).catch(() => void 0);
      if (misnamedManifest)
        throw new Error("Runtime manifests must be named RUNTIME.md");
      const manifest = path.join(directory, "RUNTIME.md");
      if ((await fs.stat(manifest).catch(() => void 0))?.isFile())
        pluginMdPaths.push(manifest);
    }
  } else pluginMdPaths.push(path.join(previous.rootPath, "PLUGIN.md"));
  const discovery = {
    id: previous.id,
    rootPath: previous.rootPath,
    ...previous.source ? { source: previous.source } : {},
    isMultiRuntime: runtimeDirs !== void 0,
    pluginMdPaths: pluginMdPaths.sort()
  };
  const definition = await loadPluginDefinition(discovery);
  assertHostVersionInRange(
    `Plugin ${discovery.id}`,
    definition.packageManifest.plugin.covel
  );
  const summary = await loadPluginSummary(discovery, void 0, definition);
  const entry = {
    id: discovery.id,
    summary,
    rootPath: discovery.rootPath,
    runtimeManifestPaths: Object.fromEntries(
      definition.manifests.map((parsed) => [
        parsed.manifest.name,
        parsed.sourcePath
      ])
    ),
    packageManifest: definition.packageManifest,
    manifests: definition.manifests,
    messages: definition.messages,
    languages: definition.languages,
    disabledRuntimes: definition.disabledRuntimes,
    ignoredFields: definition.ignoredFields,
    loadedRuntimes: /* @__PURE__ */ new Map(),
    status: "registered",
    ...discovery.source ? { source: discovery.source } : {}
  };
  const validation = createPluginRegistry();
  for (const current of entries)
    if (current.id !== discovery.id) validation.register(current);
  validation.register(entry);
  const entryDefinition = await loadPluginEntryDefinition(
    discovery,
    pluginDeclarations(definition),
    definition.manifests
  );
  return { discovery, definition, entry, entryDefinition };
}
export {
  preparePluginReload
};
