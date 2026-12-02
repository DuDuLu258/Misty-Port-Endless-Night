import { isRecord } from "../../lib/is-record.js";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { readWorldManifestSource } from "../locale-overlays.js";
import { resolveContainedPath } from "../safe-path.js";
async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
function sourceItems(value) {
  return Array.isArray(value) ? value : [value];
}
function recordLocation(source, value, index, listed) {
  const keyField = source.descriptor.key;
  const key = keyField && isRecord(value) ? value[keyField] : void 0;
  const named = typeof key === "string" || typeof key === "number" ? ` (${keyField} "${key}")` : "";
  return {
    label: listed ? `record [${index}]${named}` : typeof value === "string" ? "the text" : `the record${named}`,
    // A record that was not read from a file has no path to name.
    ...source.inlineValue === void 0 ? { path: source.descriptor.path } : {},
    ...listed ? { pointer: `[${index}]` } : {}
  };
}
async function readWorldManifest(worldRoot) {
  const { raw, editions } = await readWorldManifestSource(worldRoot);
  return isRecord(raw) ? {
    id: typeof raw.id === "string" ? raw.id : void 0,
    dimensions: raw.dimensions,
    characterSchema: raw.characterSchema,
    defaultLocale: typeof raw.defaultLocale === "string" ? raw.defaultLocale : void 0,
    editions,
    worldData: typeof raw.worldData === "string" ? raw.worldData : void 0,
    themeMusic: typeof raw.themeMusic === "string" ? raw.themeMusic : void 0,
    cover: typeof raw.cover === "string" ? raw.cover : void 0
  } : {};
}
async function resolveWorldRoot(worldId, worldsDirs) {
  for (const worldsDir of [...worldsDirs].reverse()) {
    const matches = await findWorldPackageRoots(worldId, worldsDir);
    if (matches.length > 1) {
      throw new Error(
        `Multiple world packages declare id "${worldId}" in one root`
      );
    }
    if (matches.length === 1) return matches[0];
  }
  return null;
}
async function findWorldPackageRoots(worldId, worldsDir) {
  let entries;
  try {
    entries = await readdir(worldsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const matches = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const worldDir = path.join(worldsDir, entry.name);
    const manifestPath = await resolveContainedPath(worldDir, "world.yaml", {
      rejectSymlinks: true
    });
    if (!manifestPath) continue;
    try {
      const manifest = await readWorldManifest(path.dirname(manifestPath));
      if (manifest.id === worldId) matches.push(path.dirname(manifestPath));
    } catch (error) {
      console.warn(
        `[world-data] Cannot read world manifest in ${entry.name}:`,
        error
      );
    }
  }
  return matches;
}
export {
  fileExists,
  findWorldPackageRoots,
  readWorldManifest,
  recordLocation,
  resolveWorldRoot,
  sourceItems
};
