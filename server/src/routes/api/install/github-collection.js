import { lstat, rm } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { parse as parseYaml } from "yaml";
import {
  COLLECTION_MANIFEST_FILE,
  COLLECTION_MEMBER_LIMIT,
  checkCollection,
  collectionManifestSchema,
  collectionPluginFacts,
  collectionWorldFacts,
  githubBatchInstallRequestSchema,
  githubPluginPreviewRequestSchema,
  providedContracts
} from "@covel/shared";
import { resolveUserResourceDirs } from "../../../lib/user-resource-dirs.js";
import { buildPluginSummary } from "../../../lib/plugin-descriptor.js";
import { APP_VERSION } from "../../../lib/app-version.js";
import { rollbackWorldWithLifecycle } from "../worlds/delete-route.js";
import {
  inspectBundle,
  previewLifetime,
  receiptEntry,
  signPreview,
  verifyPreview
} from "./github-preview.js";
import {
  digestEntries,
  downloadGithubEntries,
  findPluginDirectories,
  packageDirectoryName,
  parseGithubUrl,
  resolveGithubRevision,
  selectPackageEntries
} from "./github-source.js";
import { findWorldDirectories, inspectWorldBundle } from "./github-world.js";
import { withPackageMutation } from "./package-files.js";
import { validatePluginBundle } from "./plugin-bundle.js";
import {
  collectUpload,
  createCollectionExtractionBudget,
  errorResponse,
  httpError,
  isBlobLike,
  materializeEntries,
  readAllEntries,
  readInstallationJson,
  rejectByContentLength
} from "./shared.js";
import { activateWorldPackage } from "./worlds.js";
import { allowsAccess, requireAccess } from "../../../host-profile.js";
const repositoryUrl = (location) => `https://github.com/${location.owner}/${location.repo}`;
function discover(find) {
  try {
    return find();
  } catch (error) {
    if (error.httpStatus === 400 && /^No (plugin|world)/.test(error.message))
      return [];
    throw error;
  }
}
const pluginFacts = (entries, reserved, directory) => collectionPluginFacts(
  validatePluginBundle(entries, reserved, directory).manifest.plugin
);
const worldFacts = (entries, packageName) => collectionWorldFacts(
  parseYaml(
    entries.find((entry) => entry.relativePath === "world.yaml").content.toString("utf8")
  ),
  packageName
);
function availablePlugins(c) {
  const registry = c.get("pluginRegistry");
  if (!registry) return [];
  return [...registry.getAll().values()].map((entry) => {
    const summary = buildPluginSummary(entry);
    return { id: summary.id, contracts: providedContracts(summary) };
  });
}
function parseCollectionManifest(entry) {
  const parsed = collectionManifestSchema.safeParse(
    parseYaml(entry.content.toString("utf8"))
  );
  if (!parsed.success)
    throw httpError(
      400,
      `Invalid ${COLLECTION_MANIFEST_FILE}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`.trim()).join("; ")}`
    );
  return parsed.data;
}
async function installPrepared(c, prepared) {
  const dirs = resolveUserResourceDirs();
  for (const item of prepared) {
    const taken = item.kind === "world" ? Boolean(await c.get("store").getWorld(item.id)) : await lstat(path.join(dirs.plugins, item.id)).then(
      () => true,
      () => false
    );
    if (taken)
      throw httpError(
        409,
        `The ${item.kind} ${item.id} is already installed; nothing was changed`
      );
  }
  const done = [];
  try {
    for (const kind of ["plugin", "world"])
      for (const item of prepared.filter((entry) => entry.kind === kind)) {
        const root = kind === "world" ? dirs.worlds : dirs.plugins;
        await withPackageMutation(
          item.id,
          () => kind === "world" ? activateWorldPackage(c, item.id, item.entries) : materializeEntries(path.join(root, item.id), item.entries),
          root
        );
        done.push({ kind, id: item.id });
      }
  } catch (error) {
    console.error("[install] collection installation failed", error);
    const rolledBack = [];
    const retained = [];
    for (const item of [...done].reverse()) {
      try {
        if (item.kind === "world") {
          const response = await rollbackWorldWithLifecycle(c, item.id);
          if (!response.ok && response.status !== 404)
            throw new Error(`World rollback refused (${response.status})`);
        } else {
          await withPackageMutation(
            item.id,
            () => rm(path.join(dirs.plugins, item.id), {
              recursive: true,
              force: true
            }),
            dirs.plugins
          );
        }
        rolledBack.push(item);
      } catch (rollbackError) {
        retained.push(item);
        console.error(
          `[install] could not roll back ${item.kind} ${item.id}`,
          rollbackError
        );
      }
    }
    const failure = error instanceof Error && "httpStatus" in error ? error : httpError(500, "Collection installation failed");
    throw httpError(
      failure.httpStatus,
      failure.message + (retained.length ? `; rollback retained: ${retained.map((item) => `${item.kind} ${item.id}`).join(", ")}` : ""),
      { rolledBack, retained }
    );
  }
  return {
    ok: true,
    installed: done,
    restartRequired: done.some((item) => item.kind === "plugin")
  };
}
const githubCollectionRoutes = new Hono();
githubCollectionRoutes.post("/github/preview", async (c) => {
  try {
    const { url } = githubPluginPreviewRequestSchema.parse(
      await readInstallationJson(c)
    );
    const signal = c.req.raw.signal;
    const location = parseGithubUrl(url);
    const { commit, tracking } = await resolveGithubRevision(location, signal);
    const budget = createCollectionExtractionBudget();
    const archive = await downloadGithubEntries(
      location,
      commit,
      signal,
      budget
    );
    const problems = [];
    const worldsAllowed = allowsAccess(c, "world.write");
    const manifestEntry = selectPackageEntries(
      archive,
      location.directory
    ).find((entry) => entry.relativePath === COLLECTION_MANIFEST_FILE);
    let manifest;
    const members = [];
    if (manifestEntry) {
      manifest = parseCollectionManifest(manifestEntry);
      const external = /* @__PURE__ */ new Map([
        [
          `${location.owner}/${location.repo}@${commit}`,
          Promise.resolve(archive)
        ]
      ]);
      const resolveMember = async (kind, member) => {
        if (!("repository" in member))
          return {
            kind,
            location,
            commit,
            tracking,
            archive,
            directory: [location.directory, member.path].filter(Boolean).join("/")
          };
        const other = parseGithubUrl(`https://github.com/${member.repository}`);
        const key = `${member.repository}@${member.commit}`;
        if (!external.has(key))
          external.set(
            key,
            downloadGithubEntries(other, member.commit, signal, budget)
          );
        return {
          kind,
          location: other,
          commit: member.commit,
          tracking: { kind: "pinned", ref: member.commit },
          archive: await external.get(key),
          directory: member.path ?? ""
        };
      };
      for (const member of manifest.plugins)
        members.push(await resolveMember("plugin", member));
      for (const member of manifest.worlds)
        members.push(await resolveMember("world", member));
    } else {
      const here = (kind, directory) => ({
        kind,
        location,
        commit,
        tracking,
        archive,
        directory
      });
      for (const directory of discover(
        () => findPluginDirectories(archive, location.directory)
      ))
        members.push(here("plugin", directory));
      for (const directory of discover(
        () => findWorldDirectories(archive, location.directory)
      ))
        members.push(here("world", directory));
      if (members.length === 0)
        throw httpError(
          400,
          `No plugin, world, or ${COLLECTION_MANIFEST_FILE} found in this directory`
        );
      if (members.length > COLLECTION_MEMBER_LIMIT)
        throw httpError(
          400,
          "Too many packages; paste a more specific directory URL"
        );
    }
    const reserved = c.get("reservedPluginIds") ?? /* @__PURE__ */ new Set();
    const items = [];
    const plugins = [];
    const worlds = [];
    const skipped = [];
    for (const member of members) {
      if (member.kind === "world" && !worldsAllowed) {
        problems.push({
          level: "warning",
          message: `The world in ${member.directory || "/"} is left out: this host does not let you install worlds.`
        });
        continue;
      }
      const bundle = selectPackageEntries(member.archive, member.directory);
      const directoryName = packageDirectoryName(
        member.location.repo,
        member.directory
      );
      let summary;
      try {
        summary = member.kind === "world" ? await inspectWorldBundle(bundle, directoryName) : inspectBundle(bundle, reserved, directoryName);
      } catch (error) {
        if (manifest) throw error;
        skipped.push(
          `${member.directory || "/"} is left out: ${errorResponse(error).body.error.slice(0, 300)}`
        );
        continue;
      }
      if (member.kind === "world")
        worlds.push(worldFacts(bundle, directoryName));
      else plugins.push(pluginFacts(bundle, reserved, directoryName));
      const preview = {
        ...summary,
        source: {
          repository: repositoryUrl(member.location),
          commit: member.commit,
          path: member.directory,
          digest: digestEntries(bundle),
          tracking: member.tracking
        },
        expiresAt: Date.now() + previewLifetime
      };
      items.push({
        ...preview,
        kind: member.kind,
        token: signPreview({
          action: member.kind === "world" ? "world-install" : "install",
          plugin: preview
        })
      });
    }
    if (items.length === 0 && skipped.length > 0)
      throw httpError(400, `Nothing here can be installed. ${skipped[0]}`);
    problems.push(
      ...skipped.map((message) => ({ level: "warning", message })),
      ...checkCollection({
        worlds,
        plugins,
        available: availablePlugins(c),
        hostVersion: APP_VERSION,
        collectionRange: manifest?.covel
      })
    );
    const body = {
      collection: manifest ? {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version ?? null,
        author: manifest.author?.name ?? null
      } : null,
      items,
      problems
    };
    return c.json(body);
  } catch (error) {
    const { status, body } = errorResponse(error);
    return c.json(body, status);
  }
});
githubCollectionRoutes.post("/github/batch", async (c) => {
  try {
    const { tokens } = githubBatchInstallRequestSchema.parse(
      await readInstallationJson(c)
    );
    const signal = c.req.raw.signal;
    const reserved = c.get("reservedPluginIds") ?? /* @__PURE__ */ new Set();
    const archives = /* @__PURE__ */ new Map();
    const budget = createCollectionExtractionBudget();
    const prepared = [];
    for (const token of new Set(tokens)) {
      const signed = verifyPreview(token);
      if (signed.action !== "install" && signed.action !== "world-install")
        throw httpError(400, "Expected an installation preview");
      const kind = signed.action === "world-install" ? "world" : "plugin";
      if (kind === "world") {
        const denied = requireAccess(c, "world.write");
        if (denied) return denied;
      }
      const preview = signed.plugin;
      const key = `${preview.source.repository}@${preview.source.commit}`;
      if (!archives.has(key))
        archives.set(
          key,
          downloadGithubEntries(
            parseGithubUrl(preview.source.repository),
            preview.source.commit,
            signal,
            budget
          )
        );
      const entries = selectPackageEntries(
        await archives.get(key),
        preview.source.path
      );
      if (digestEntries(entries) !== preview.source.digest)
        throw httpError(
          409,
          "Package content changed; parse and review it again"
        );
      const summary = kind === "world" ? await inspectWorldBundle(
        entries,
        packageDirectoryName(
          preview.source.repository,
          preview.source.path
        )
      ) : inspectBundle(
        entries,
        reserved,
        packageDirectoryName(
          preview.source.repository,
          preview.source.path
        )
      );
      if (summary.id !== preview.id)
        throw httpError(409, "Package identity changed");
      if (prepared.some((item) => item.kind === kind && item.id === summary.id))
        throw httpError(400, `The ${kind} ${summary.id} is listed twice`);
      prepared.push({
        kind,
        id: summary.id,
        entries: [...entries, receiptEntry(preview)]
      });
    }
    for (const token of tokens) verifyPreview(token);
    signal.throwIfAborted();
    return c.json(await installPrepared(c, prepared), 201);
  } catch (error) {
    const { status, body } = errorResponse(error);
    return c.json(body, status);
  }
});
githubCollectionRoutes.post("/collection", async (c) => {
  try {
    const tooLarge = rejectByContentLength(c.req.header("content-length"));
    if (tooLarge) throw tooLarge;
    const file = (await c.req.formData()).get("file");
    if (!isBlobLike(file))
      throw httpError(400, 'multipart field "file" is required');
    const entries = await readAllEntries(
      await collectUpload(file),
      "/covel-collection-install-sentinel",
      createCollectionExtractionBudget()
    );
    const manifestEntry = entries.find(
      (entry) => entry.relativePath === COLLECTION_MANIFEST_FILE
    );
    if (!manifestEntry)
      throw httpError(
        400,
        `${COLLECTION_MANIFEST_FILE} must be at the top level of the ZIP`
      );
    const manifest = parseCollectionManifest(manifestEntry);
    const reserved = c.get("reservedPluginIds") ?? /* @__PURE__ */ new Set();
    const prepared = [];
    const plugins = [];
    const worlds = [];
    for (const [kind, members] of [
      ["plugin", manifest.plugins],
      ["world", manifest.worlds]
    ])
      for (const member of members) {
        if ("repository" in member)
          throw httpError(
            400,
            `A collection ZIP must contain every member; ${member.repository} is pinned in another repository`
          );
        const bundle = selectPackageEntries(entries, member.path);
        const packageName = packageDirectoryName("", member.path);
        if (kind === "world") {
          const denied = requireAccess(c, "world.write");
          if (denied) return denied;
          const { id } = await inspectWorldBundle(bundle, packageName);
          worlds.push(worldFacts(bundle, packageName));
          prepared.push({ kind, id, entries: bundle });
        } else {
          const { pluginId, manifest: manifest2 } = validatePluginBundle(
            bundle,
            reserved,
            packageName || void 0
          );
          plugins.push(collectionPluginFacts(manifest2.plugin));
          prepared.push({ kind, id: pluginId, entries: bundle });
        }
      }
    const errors = checkCollection({
      worlds,
      plugins,
      available: availablePlugins(c),
      hostVersion: APP_VERSION,
      collectionRange: manifest.covel
    }).filter((problem) => problem.level === "error");
    if (errors.length > 0)
      throw httpError(400, errors.map((item) => item.message).join(" "));
    return c.json(await installPrepared(c, prepared), 201);
  } catch (error) {
    const { status, body } = errorResponse(error);
    return c.json(body, status);
  }
});
export {
  githubCollectionRoutes
};
