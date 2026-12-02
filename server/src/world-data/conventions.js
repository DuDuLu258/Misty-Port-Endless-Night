import {
  KERNEL_WORLD_DATA_PATHS,
  authoringSourceKind,
  canonicalizeLocale,
  compareText,
  isKnownLocale,
  isReservedWorldPackagePath,
  worldDataSourceIdRegex
} from "@covel/shared";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { resolveContainedPath } from "./safe-path.js";
const KERNEL_SOURCES = [
  {
    id: "dimensions",
    entry: {
      kind: "yaml",
      path: KERNEL_WORLD_DATA_PATHS.dimensions,
      schema: "covel://world/dimensions",
      to: "world:metadata.dimensions"
    }
  },
  {
    id: "lorebook",
    entry: {
      kind: "yaml",
      path: KERNEL_WORLD_DATA_PATHS.lorebook,
      to: "lorebook",
      key: "id"
    }
  },
  {
    id: "characters",
    entry: {
      kind: "json",
      path: KERNEL_WORLD_DATA_PATHS.characters,
      to: "characters",
      key: "id"
    }
  }
];
function pluginSourceEntry(contract, source) {
  const kind = authoringSourceKind(source.path);
  if (!kind)
    throw new Error(
      `authoring.source.path ${source.path} names neither a .yaml, .yml or .json file nor a media directory`
    );
  if (kind === "media")
    return {
      kind: "media",
      path: source.path,
      to: "media",
      indexTo: `contract:${contract}`,
      key: source.key ?? "filename"
    };
  return {
    kind,
    path: source.path,
    schema: `contract:${contract}`,
    to: `contract:${contract}${source.lorebook ? "+lorebook" : ""}`,
    key: source.key ?? "id",
    ...source.localeArrayKeys ? { localeArrayKeys: [...source.localeArrayKeys] } : {},
    ...source.visibility === "hidden" ? { visibility: "hidden" } : {}
  };
}
function claimsOf(catalogue, activePlugins) {
  const claims = KERNEL_SOURCES.map((source) => ({ source }));
  const entries = [...catalogue.getAll()].filter(
    ([pluginId, entry]) => entry.status !== "error" && (!activePlugins || activePlugins.includes(pluginId))
  ).sort(([a], [b]) => compareText(a, b));
  for (const [pluginId, entry] of entries)
    for (const [namespace, declaration] of Object.entries(
      entry.packageManifest?.plugin?.contributes?.data ?? {}
    )) {
      const source = declaration.authoring?.source;
      if (!source) continue;
      for (const contract of declaration.accepts ?? [])
        claims.push({
          source: {
            // A source ID is the namespace; the plugin ID is added when two
            // plugins use the same namespace.
            id: claims.some((item) => item.source.id === namespace) ? `${pluginId}-${namespace}` : namespace,
            entry: pluginSourceEntry(contract, source)
          },
          claimant: {
            pluginId,
            label: `${pluginId}/${namespace} (${contract})`
          }
        });
    }
  return claims;
}
function claimCounts(claims) {
  const counts = /* @__PURE__ */ new Map();
  for (const { source } of claims)
    counts.set(source.entry.path, (counts.get(source.entry.path) ?? 0) + 1);
  return counts;
}
function conventionsOfPlugins(catalogue, activePlugins) {
  const claims = claimsOf(catalogue, activePlugins);
  const counts = claimCounts(claims);
  return claims.filter(({ source }) => counts.get(source.entry.path) === 1).map(({ source }) => source);
}
function conventionCollisions(catalogue, activePlugins) {
  const claims = claimsOf(catalogue, activePlugins);
  const counts = claimCounts(claims);
  const byPath = /* @__PURE__ */ new Map();
  for (const { source, claimant } of claims)
    if (claimant && (counts.get(source.entry.path) ?? 0) > 1)
      byPath.set(source.entry.path, [
        ...byPath.get(source.entry.path) ?? [],
        claimant
      ]);
  return [...byPath].sort(([a], [b]) => compareText(a, b)).map(([path2, claimants]) => ({ path: path2, claimants }));
}
async function conventionCollisionDiagnostics(worldRoot, collisions, named = []) {
  const diagnostics = [];
  for (const collision of collisions) {
    if (named.includes(collision.path)) continue;
    if (isDirectoryConvention(collision.path)) {
      const files = await directoryFiles(worldRoot, collision.path, /* @__PURE__ */ new Set());
      if (files.every((file) => named.includes(file))) continue;
    } else {
      const full = await resolveContainedPath(worldRoot, collision.path, {
        rejectSymlinks: true
      });
      if (!full || !await stat(full).catch(() => void 0)) continue;
    }
    diagnostics.push({
      level: "warning",
      code: "convention-collision",
      path: collision.path,
      message: `${collision.path} is not imported: more than one plugin names it as the file of its data (${collision.claimants.map((item) => item.label).join(", ")})`,
      hint: "Write a worldData descriptor that lists this file with the contract it is for."
    });
  }
  return diagnostics;
}
function characterBlockRoutes(catalogue, activePlugins) {
  const claims = /* @__PURE__ */ new Map();
  const entries = [...catalogue.getAll()].filter(
    ([pluginId, entry]) => entry.status !== "error" && (!activePlugins || activePlugins.includes(pluginId))
  ).sort(([a], [b]) => compareText(a, b));
  for (const [pluginId, entry] of entries)
    for (const [namespace, declaration] of Object.entries(
      entry.packageManifest?.plugin?.contributes?.data ?? {}
    )) {
      const field = declaration.authoring?.characterField;
      if (!field) continue;
      for (const contract of declaration.accepts ?? []) {
        const claim = claims.get(field) ?? {
          contracts: /* @__PURE__ */ new Set(),
          claimants: []
        };
        claim.contracts.add(contract);
        claim.claimants.push(`${pluginId}/${namespace} (${contract})`);
        claims.set(field, claim);
      }
    }
  const routes = [];
  const collisions = [];
  for (const [field, claim] of [...claims].sort(
    ([a], [b]) => compareText(a, b)
  )) {
    if (claim.contracts.size > 1)
      collisions.push({ field, claimants: claim.claimants });
    else routes.push({ field, contract: [...claim.contracts][0] });
  }
  return { routes, collisions };
}
let conventions = KERNEL_SOURCES;
function setWorldDataConventions(sources) {
  conventions = sources;
}
function sourceRank(entry) {
  if (entry.to === "world:metadata.dimensions") return 0;
  if (entry.kind === "media") return 1;
  if (entry.to === "characters") return 3;
  return 2;
}
const DIRECTORY_PATTERN = /^(.+)\/\*(\.[^./*]+)$/;
function isDirectoryConvention(conventionalPath) {
  return DIRECTORY_PATTERN.test(conventionalPath);
}
function fileSourceId(id, stem, taken) {
  const base = `${id}-${stem.replace(/[^A-Za-z0-9_-]+/g, "-")}`.slice(0, 64);
  let candidate = worldDataSourceIdRegex.test(base) ? base : id;
  for (let n = 2; taken.has(candidate); n++)
    candidate = `${base.slice(0, 60)}-${n}`;
  taken.add(candidate);
  return candidate;
}
async function directoryFiles(worldRoot, pattern, owned) {
  const [, directory, extension] = DIRECTORY_PATTERN.exec(pattern);
  const full = await resolveContainedPath(worldRoot, directory, {
    rejectSymlinks: true
  });
  if (!full) return [];
  let entries;
  try {
    entries = await readdir(full, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => {
    if (!entry.isFile() || entry.name.startsWith(".")) return false;
    if (!entry.name.endsWith(extension)) return false;
    const stem = entry.name.slice(0, -extension.length);
    const tag = /\.([^.]+)$/.exec(stem)?.[1];
    const locale = tag ? canonicalizeLocale(tag) : void 0;
    if (locale && isKnownLocale(locale)) return false;
    const file = `${directory}/${entry.name}`;
    return !owned.has(file) && !isReservedWorldPackagePath(file);
  }).map((entry) => `${directory}/${entry.name}`).sort(compareText);
}
async function exists(worldRoot, source) {
  const full = await resolveContainedPath(worldRoot, source.entry.path, {
    rejectSymlinks: true
  });
  if (!full) return false;
  try {
    const info = await stat(full);
    return source.entry.kind === "media" ? info.isDirectory() : info.isFile();
  } catch {
    return false;
  }
}
async function presentConventionalSources(worldRoot, known = conventions) {
  const owned = new Set(
    known.map((source) => source.entry.path).filter((file) => !isDirectoryConvention(file))
  );
  const taken = new Set(known.map((source) => source.id));
  const present = [];
  for (const source of known) {
    if (!isDirectoryConvention(source.entry.path)) {
      if (await exists(worldRoot, source)) present.push(source);
      continue;
    }
    for (const file of await directoryFiles(
      worldRoot,
      source.entry.path,
      owned
    ))
      present.push({
        id: fileSourceId(
          source.id,
          path.basename(file, path.extname(file)),
          taken
        ),
        entry: { ...source.entry, path: file }
      });
  }
  return present.map((source, index) => ({ source, index })).sort(
    (a, b) => sourceRank(a.source.entry) - sourceRank(b.source.entry) || a.index - b.index
  ).map(({ source }) => source);
}
async function conventionalDescriptor(worldRoot, known) {
  const sources = await presentConventionalSources(worldRoot, known);
  if (sources.length === 0) return void 0;
  return {
    sources: Object.fromEntries(
      sources.map((source) => [source.id, source.entry])
    )
  };
}
async function worldHasData(worldRoot, worldDataPath, known) {
  return Boolean(worldDataPath) || (await presentConventionalSources(worldRoot, known)).length > 0;
}
export {
  KERNEL_SOURCES,
  characterBlockRoutes,
  conventionCollisionDiagnostics,
  conventionCollisions,
  conventionalDescriptor,
  conventionsOfPlugins,
  pluginSourceEntry,
  setWorldDataConventions,
  sourceRank,
  worldHasData
};
