import path from "node:path";
function buildPluginLoadDiagnostics(entry) {
  function publicDiagnostic(diagnostic) {
    const relative = entry.rootPath ? path.relative(entry.rootPath, diagnostic.sourcePath) : path.basename(diagnostic.sourcePath);
    const sourcePath = (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? path.basename(diagnostic.sourcePath) : relative).split(path.sep).join("/");
    const message = diagnostic.message.split(diagnostic.sourcePath).join(sourcePath);
    return {
      ...diagnostic,
      sourcePath,
      message: entry.rootPath ? message.split(entry.rootPath).join("<plugin>") : message
    };
  }
  return {
    ...entry.disabledRuntimes?.length ? { disabledRuntimes: entry.disabledRuntimes.map(publicDiagnostic) } : {},
    ...entry.ignoredFields?.length ? { ignoredFields: entry.ignoredFields.map(publicDiagnostic) } : {}
  };
}
export {
  buildPluginLoadDiagnostics
};
