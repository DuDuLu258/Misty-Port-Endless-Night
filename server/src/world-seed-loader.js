import { readGeneratedWorldMarker } from "@covel/create";
import { worldRecordFromManifest } from "./world-data/world-record.js";
import { worldPackageDigest } from "./world-data/package-digest.js";
import { readReceipt } from "./routes/api/install/package-files.js";
import { isWorldDeleting, worldOperationLockId } from "./world-lifecycle.js";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  validateWorldManifest,
  worldAccentColorSchema,
  formatValidationErrors,
  canonicalizeLocale,
  WORLD_EDITIONS_KEY,
  WORLD_LOCALIZED_TEXT_KEY
} from "@covel/shared";
import { resolveContainedPath } from "./world-data/safe-path.js";
import {
  findMisnamedLocaleFiles,
  misnamedLocaleMessage,
  readWorldManifestSource
} from "./world-data/locale-overlays.js";
import { loadWorldDataSummary } from "./world-data/world-load.js";
import {
  fileExists,
  readWorldManifest
} from "./world-data/session-import/utils.js";
async function resolveLocaleFilePath(worldDir, relativePath, defaultLocale) {
  const parsed = path.parse(relativePath);
  const locale = canonicalizeLocale(defaultLocale);
  if (locale) {
    const localePath = path.join(
      parsed.dir,
      `${parsed.name}.${locale}${parsed.ext}`
    );
    const safePath2 = await resolveSafePath(worldDir, localePath);
    if (safePath2 && await fileExists(safePath2)) return safePath2;
  }
  const safePath = await resolveSafePath(worldDir, relativePath);
  return safePath && await fileExists(safePath) ? safePath : null;
}
async function readLore(worldDir, defaultLocale) {
  const resolvedPath = await resolveLocaleFilePath(
    worldDir,
    "WORLD.md",
    defaultLocale
  );
  return resolvedPath ? readFile(resolvedPath, "utf-8") : "";
}
async function resolveSafePath(worldDir, relativePath) {
  return resolveContainedPath(worldDir, relativePath, {
    rejectSymlinks: true
  });
}
async function loadSingleWorld(worldDir, options) {
  const yamlPath = await resolveSafePath(worldDir, "world.yaml");
  if (!yamlPath) return null;
  const packageDigest = await worldPackageDigest(worldDir);
  const source = await readWorldManifestSource(worldDir);
  for (const issue of source.issues)
    console.warn(
      `[world-seed] ${path.basename(worldDir)}: ${issue.file}: ${issue.path} ${issue.message}`
    );
  let raw = source.raw;
  if (raw?.accentColor !== void 0) {
    const accent = worldAccentColorSchema.safeParse(raw.accentColor);
    if (!accent.success) {
      const world = typeof raw.id === "string" ? raw.id : path.basename(worldDir);
      console.warn(
        `[world-seed] ${world}: world.yaml: accentColor ignored: ${accent.error.issues.map((issue) => issue.message).join("; ")} Using the default accent colour.`
      );
      raw = { ...raw };
      delete raw.accentColor;
    }
  }
  const validation = validateWorldManifest(raw, {
    ignoreUnknownRootFields: true
  });
  for (const field of validation.ignoredFields ?? [])
    console.warn(
      `[world-seed] ${path.basename(worldDir)}: world.yaml: ${field}: unknown field ignored`
    );
  if (validation.droppedSections?.length)
    console.warn(
      `[world-seed] ${path.basename(worldDir)}: world.yaml: pluginPolicy ignored; sessions start with the plugins every session has:
${formatValidationErrors(validation.droppedSections)}`
    );
  if (!validation.valid) {
    const dirName = path.basename(worldDir);
    console.warn(
      `[world-seed] Invalid world.yaml in ${dirName}:
${formatValidationErrors(validation.errors)}`
    );
    return null;
  }
  const manifest = validation.data;
  const worldId = manifest.id;
  const defaultLocale = manifest.defaultLocale;
  const worldDataPath = manifest.worldData;
  const editions = source.editions;
  const inlineDimensions = manifest.dimensions ?? {};
  const lore = await readLore(worldDir, defaultLocale);
  const loreEditions = Object.fromEntries(
    await Promise.all(
      editions.map(
        async (locale) => [locale, await readLore(worldDir, locale)]
      )
    )
  );
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const packageReceipt = await readReceipt(worldDir).catch(() => null);
  const baseRecord = worldRecordFromManifest(
    manifest,
    lore,
    {
      ...packageReceipt ? {
        packageManaged: true,
        storage: {
          scope: "server",
          backend: "file",
          path: path.dirname(worldDir),
          durable: true
        }
      } : {},
      source: options?.source ?? (packageReceipt ? "generated-file" : "file"),
      ...packageDigest ? { packageDigest } : {},
      ...options?.storage ? { storage: options.storage } : {},
      // Written by the world generator: the app may rewrite this package
      // while it holds only the files the marker lists.
      ...await readGeneratedWorldMarker(worldDir) ? { generated: true } : {},
      dimensions: Object.keys(inlineDimensions).length > 0 ? inlineDimensions : void 0,
      // The locales the world has content for; a session is in one of them.
      ...editions.length > 1 ? { [WORLD_EDITIONS_KEY]: editions } : {}
    },
    now
  );
  const worldData = await loadWorldDataSummary({
    worldRoot: worldDir,
    covelHome: options?.covelHome,
    includeOverrides: options?.includeWorldDataOverrides,
    worldId,
    worldDataPath,
    defaultLocale,
    metadata: {
      ...baseRecord.metadata,
      [WORLD_LOCALIZED_TEXT_KEY]: {
        ...baseRecord.metadata?.[WORLD_LOCALIZED_TEXT_KEY],
        lore: loreEditions
      }
    },
    now
  });
  for (const diagnostic of worldData.diagnostics) {
    if (diagnostic.level === "error") {
      console.warn(
        `[world-seed] ${worldId}: worldData ${diagnostic.sourceId ? `${diagnostic.sourceId}: ` : ""}${diagnostic.message}`
      );
    }
  }
  const misnamed = await findMisnamedLocaleFiles(worldDir, editions);
  const misnamedDiagnostics = misnamed.map((item) => ({
    level: "error",
    path: item.file,
    message: `${misnamedLocaleMessage(item)}; the file is ignored`,
    hint: `Rename it to \`${item.renamed}\`. A translation file names the locale of its edition exactly.`
  }));
  for (const item of misnamed)
    console.warn(
      `[world-seed] ${worldId}: ${item.file} is ignored: ${misnamedLocaleMessage(item)}. Rename it to ${item.renamed}.`
    );
  options?.onWorldDataDiagnostics?.([
    ...worldData.diagnostics,
    ...misnamedDiagnostics
  ]);
  if (worldData.summary?.sources.some(
    (source2) => source2.target === "world:metadata.dimensions" && source2.diagnostics.error > 0
  ))
    return null;
  return { ...baseRecord, metadata: worldData.metadata };
}
async function loadWorldPackages(worldsDir) {
  const entries = await readdir(worldsDir, { withFileTypes: true }).catch(
    (error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  const packages = [];
  const identityCounts = /* @__PURE__ */ new Map();
  let complete = true;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const worldDir = path.join(worldsDir, entry.name);
    try {
      try {
        await access(path.join(worldDir, "world.yaml"));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const manifestPath = await resolveSafePath(worldDir, "world.yaml");
      if (!manifestPath) {
        complete = false;
        continue;
      }
      const { id } = await readWorldManifest(worldDir);
      if (id) {
        identityCounts.set(id, (identityCounts.get(id) ?? 0) + 1);
        packages.push({ id, directory: worldDir });
      } else complete = false;
    } catch (err) {
      complete = false;
      console.warn(`[world-seed] Failed to load world ${entry.name}:`, err);
    }
  }
  const uniquePackages = packages.filter((record) => {
    if (identityCounts.get(record.id) === 1) return true;
    complete = false;
    console.warn(
      `[world-seed] Duplicate world id "${record.id}"; keeping stored state.`
    );
    return false;
  });
  return {
    packages: uniquePackages,
    worldIds: [...identityCounts.keys()],
    complete
  };
}
async function seedWorlds(store, worldsDir, sessionLock, excludedWorldIds = /* @__PURE__ */ new Set()) {
  const inventory = await loadWorldPackages(worldsDir);
  let complete = inventory.complete;
  const loaded = [];
  for (const entry of inventory.packages) {
    if (excludedWorldIds.has(entry.id)) continue;
    try {
      await sessionLock.withLock(worldOperationLockId(entry.id), async () => {
        const existing = await store.getWorld(entry.id);
        if (existing && isWorldDeleting(existing)) return;
        const record = await loadSingleWorld(entry.directory);
        if (!record || record.id !== entry.id) {
          complete = false;
          return;
        }
        await store.upsertWorld(
          preserveWorldProvenance(record, existing ?? void 0)
        );
        loaded.push(record.id);
      });
    } catch (error) {
      complete = false;
      console.warn(`[world-seed] Failed to load world ${entry.id}:`, error);
    }
  }
  if (loaded.length > 0) {
    console.log(
      `[world-seed] Loaded ${loaded.length} world(s): ${loaded.join(", ")}`
    );
  }
  return { worldIds: inventory.worldIds, complete };
}
function preserveWorldProvenance(record, existing) {
  if (!existing) return record;
  if (existing.metadata?.packageModified) return existing;
  const { source, storage } = existing.metadata ?? {};
  return {
    ...record,
    createdAt: existing.createdAt,
    metadata: {
      ...record.metadata,
      ...source === void 0 ? {} : { source },
      ...storage === void 0 ? {} : { storage }
    }
  };
}
async function reconcileSeededWorlds(store, liveWorldIds, sessionLock) {
  const removed = [];
  const keptWithSessions = [];
  const worlds = await store.listWorlds();
  for (const world of worlds) {
    if (liveWorldIds.has(world.id)) continue;
    await sessionLock.withLock(worldOperationLockId(world.id), async () => {
      const live = await store.getWorld(world.id);
      if (!live || live.metadata?.source !== "file" || live.metadata.packageModified || isWorldDeleting(live))
        return;
      const sessions = await store.listSessions();
      if (sessions.some((session) => session.worldId === world.id)) {
        keptWithSessions.push(world.id);
        return;
      }
      await store.deleteWorld(world.id);
      removed.push(world.id);
    });
  }
  return { removed, keptWithSessions };
}
export {
  loadSingleWorld,
  preserveWorldProvenance,
  reconcileSeededWorlds,
  resolveLocaleFilePath,
  seedWorlds
};
