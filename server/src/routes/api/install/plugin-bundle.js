import path from "node:path";
import { z } from "zod";
import { pluginIdSchema } from "@covel/shared";
import {
  missingDefaultHandler,
  packageModuleTypeProblem,
  pluginImportReferences,
  readPlainYamlFrontmatter,
  runtimeDirectoryDiagnostics,
  parsePluginMd,
  validatePluginFiles,
  compileInlineRuntime,
  parseRuntimeMd,
  validatePluginDeclarations,
  multiRuntimeRootDiagnostics,
  withDerivedPackageFields
} from "@covel/plugin-loader";
import { assertHostVersionInRange } from "../../../lib/app-version.js";
import {
  assertNoReservedInstallFiles,
  httpError
} from "./shared.js";
function readPluginFrontmatter(content) {
  try {
    return readPlainYamlFrontmatter(content).data;
  } catch (error) {
    throw httpError(
      400,
      error instanceof Error ? error.message : String(error)
    );
  }
}
const installPackageSchema = z.object({
  name: z.unknown().optional(),
  type: z.unknown().optional(),
  dependencies: z.record(z.string(), z.unknown()).optional(),
  optionalDependencies: z.record(z.string(), z.unknown()).optional(),
  peerDependencies: z.record(z.string(), z.unknown()).optional()
});
function validateRuntimeDependencies(pkg) {
  const declared = ["dependencies", "optionalDependencies", "peerDependencies"].filter((field) => Object.keys(pkg[field] ?? {}).length > 0);
  if (declared.length)
    throw new Error(
      `package.json declares runtime dependencies in ${declared.join(", ")}. Bundle the runtime dependencies into self-contained release files and remove these declarations (or leave empty maps); devDependencies are allowed. The installer never runs package managers or build scripts.`
    );
}
function readPackageJson(entries) {
  const entry = entries.find((e) => e.relativePath === "package.json");
  if (!entry) return void 0;
  try {
    return installPackageSchema.parse(
      JSON.parse(entry.content.toString("utf-8"))
    );
  } catch (error) {
    throw httpError(
      400,
      `package.json is not valid: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
function idFromPackageName(name) {
  if (typeof name !== "string" || !name.trim()) return void 0;
  const base = name.trim().split("/").at(-1) ?? "";
  return base.startsWith("plugin-") ? base.slice("plugin-".length) : base;
}
function validPluginId(id) {
  return id.length <= 64 && pluginIdSchema.safeParse(id).success;
}
function installPluginId(frontmatter, directory, packageJson) {
  if (frontmatter.id !== void 0) {
    const written = String(frontmatter.id);
    if (!validPluginId(written))
      throw httpError(400, `invalid plugin id in PLUGIN.md: ${written}`);
    return written;
  }
  const candidates = [directory, idFromPackageName(packageJson?.name)].filter(
    (candidate) => Boolean(candidate)
  );
  const id = candidates.find(validPluginId);
  if (id) return id;
  throw httpError(
    400,
    candidates.length ? `PLUGIN.md writes no id, and neither ${candidates.map((c) => `"${c}"`).join(" nor ")} is a plugin ID (lowercase letters, digits and hyphens); write id in PLUGIN.md` : "PLUGIN.md writes no id, and the package has no directory or package.json name to take it from; write id in PLUGIN.md"
  );
}
const MACOS_METADATA = "__MACOSX/";
function unwrapPackageDirectory(entries) {
  if (entries.some((entry) => entry.relativePath === "PLUGIN.md"))
    return { entries };
  const files = entries.filter(
    (entry) => !entry.relativePath.startsWith(MACOS_METADATA)
  );
  const roots = new Set(files.map((entry) => entry.relativePath.split("/")[0]));
  const [directory] = roots;
  if (roots.size !== 1 || !directory || !files.some((entry) => entry.relativePath === `${directory}/PLUGIN.md`))
    return { entries };
  return {
    directory,
    entries: files.map((entry) => ({
      ...entry,
      relativePath: entry.relativePath.slice(directory.length + 1)
    }))
  };
}
function validatePluginBundle(entries, reservedPluginIds, directory) {
  assertNoReservedInstallFiles(entries);
  for (const entry of entries) {
    if (/^(?:PLUGIN(?:\.[a-zA-Z0-9-]+)?|runtimes\/[^/]+\/(?:PLUGIN|RUNTIME)(?:\.[a-zA-Z0-9-]+)?)\.md$/.test(
      entry.relativePath
    ))
      readPluginFrontmatter(entry.content.toString("utf8"));
  }
  const manifestEntry = entries.find(
    (entry) => entry.relativePath === "PLUGIN.md"
  );
  if (!manifestEntry) {
    throw httpError(
      400,
      "no root PLUGIN.md found; every plugin requires a root declaration"
    );
  }
  const packageJson = readPackageJson(entries);
  const pluginId = installPluginId(
    readPluginFrontmatter(manifestEntry.content.toString("utf8")),
    directory,
    packageJson
  );
  if ([...reservedPluginIds].some(
    (id) => id.toLowerCase() === pluginId.toLowerCase()
  )) {
    throw httpError(
      409,
      `plugin id "${pluginId}" is reserved for a builtin plugin`
    );
  }
  const runtimeFiles = /* @__PURE__ */ new Map();
  for (const entry of entries) {
    const match = /^runtimes\/([^/]+)\/(.+)$/.exec(entry.relativePath);
    const runtimeDirectory = match?.[1];
    const file = match?.[2];
    if (!runtimeDirectory || !file) continue;
    const files = runtimeFiles.get(runtimeDirectory) ?? [];
    files.push(file);
    runtimeFiles.set(runtimeDirectory, files);
  }
  for (const [runtimeDirectory, files] of runtimeFiles) {
    const diagnostic = runtimeDirectoryDiagnostics(
      `runtimes/${runtimeDirectory}`,
      files
    );
    const problem = diagnostic.error ?? diagnostic.warning;
    if (problem) throw httpError(400, problem);
  }
  const children = entries.filter(
    (entry) => /^runtimes\/[^/]+\/RUNTIME\.md$/.test(entry.relativePath)
  );
  const exists = (relativePath) => entries.some((entry) => entry.relativePath === relativePath);
  try {
    const parsed = parsePluginMd(
      manifestEntry.content.toString("utf8"),
      `${pluginId}/PLUGIN.md`
    );
    assertHostVersionInRange(`Plugin ${pluginId}`, parsed.plugin.covel);
    if (entries.some((entry) => entry.relativePath.startsWith("runtimes/"))) {
      const diagnostics = multiRuntimeRootDiagnostics(parsed.rawFrontmatter);
      if (diagnostics.length)
        throw new Error(diagnostics.map((d) => d.message).join("\n"));
    }
    const inline = compileInlineRuntime(parsed);
    const declarations = inline ? [inline] : [];
    for (const child of children)
      declarations.push(
        parseRuntimeMd(
          child.content.toString("utf8"),
          `${pluginId}/${child.relativePath}`,
          parsed.plugin
        )
      );
    for (const declaration of declarations) {
      const disabled = missingDefaultHandler(pluginId, declaration, exists);
      if (disabled) throw new Error(disabled.message);
    }
    const root = withDerivedPackageFields(parsed, declarations, exists);
    validatePluginDeclarations(root);
    validatePluginFiles(root, declarations, (absolutePath) => {
      const relative = path.relative(path.resolve(pluginId), absolutePath).split(path.sep).join("/");
      const entry = entries.find(
        (candidate) => candidate.relativePath === relative
      );
      if (!entry) throw new Error("File not found");
      return entry.content.toString("utf8");
    });
    if (packageJson) {
      validateRuntimeDependencies(packageJson);
      const moduleProblem = packageModuleTypeProblem(packageJson);
      if (moduleProblem) throw new Error(moduleProblem);
    }
    for (const entry of entries) {
      if (/^PLUGIN\.[a-zA-Z0-9-]+\.md$/.test(entry.relativePath)) {
        parsePluginMd(
          entry.content.toString("utf8"),
          `${pluginId}/${entry.relativePath}`,
          root.rawFrontmatter
        );
      } else if (/^runtimes\/[^/]+\/RUNTIME\.[a-zA-Z0-9-]+\.md$/.test(entry.relativePath)) {
        const canonicalPath = entry.relativePath.replace(
          /RUNTIME\.[^.]+\.md$/,
          "RUNTIME.md"
        );
        const canonical = declarations.find(
          (record) => record.sourcePath === `${pluginId}/${canonicalPath}`
        );
        if (!canonical)
          throw new Error(
            `Localized runtime has no canonical RUNTIME.md: ${entry.relativePath}`
          );
        parseRuntimeMd(
          entry.content.toString("utf8"),
          `${pluginId}/${entry.relativePath}`,
          root.plugin,
          canonical.rawFrontmatter
        );
      }
    }
    return {
      pluginId,
      manifest: root,
      version: root.plugin.version ?? null,
      // The resolved entry counts: `server/index.js` is the entry of a
      // package that names none.
      hasServerCode: pluginImportReferences(root, declarations).length > 0 || entries.some(
        (entry) => /\.(?:[cm]?[jt]s|tsx|node|wasm)$/i.test(entry.relativePath)
      )
    };
  } catch (error) {
    throw httpError(
      400,
      error instanceof Error ? error.message : String(error)
    );
  }
}
export {
  readPluginFrontmatter,
  unwrapPackageDirectory,
  validatePluginBundle
};
