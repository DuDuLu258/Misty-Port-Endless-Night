import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  DEFAULT_LOCALE,
  resolveWorldDimensionsLocale,
  validateWorldManifest,
  parseWorldDataTarget
} from "@covel/shared";
import { loadWorldDataDescriptor } from "./descriptor.js";
import { sourceItems } from "./session-import/utils.js";
import { readWorldDataSource } from "./source-reader.js";
function isEntry(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function addLorebook(content, entries) {
  for (const entry of entries) {
    if (!isEntry(entry)) continue;
    const kind = isEntry(entry.extra) ? entry.extra.sourceKind : void 0;
    (kind === "rule" ? content.rules : content.lorebook).push(entry);
  }
}
async function contentFromFiles(record, worldRoot) {
  const content = {
    characters: [],
    lorebook: [],
    rules: [],
    contractData: []
  };
  const worldDataPath = record.metadata?.worldDataPath;
  const { sources } = await loadWorldDataDescriptor({
    worldRoot,
    worldId: record.id,
    worldDataPath: typeof worldDataPath === "string" ? worldDataPath : void 0
  });
  for (const source of sources) {
    const target = parseWorldDataTarget(source.descriptor.to);
    if (!target || target.kind === "media" || target.kind === "world-metadata")
      continue;
    const { value } = await readWorldDataSource(source);
    if (value === void 0) continue;
    const items = sourceItems(value).filter(isEntry);
    if (target.kind === "characters") content.characters.push(...items);
    else if (target.kind === "lorebook") addLorebook(content, items);
    else
      for (const item of items)
        if (typeof item.id === "string")
          content.contractData.push({
            contract: target.contract,
            key: item.id,
            value: item
          });
  }
  return content;
}
function contentFromRecord(record) {
  const metadata = record.metadata ?? {};
  const list = (value) => Array.isArray(value) ? value.filter(isEntry) : [];
  const content = {
    characters: list(metadata.embeddedCharacters),
    lorebook: [],
    rules: [],
    contractData: list(metadata.contractData).map(
      ({ contract, key, value }) => ({ contract, key, value })
    )
  };
  addLorebook(content, list(metadata.embeddedLorebook));
  return content;
}
function manifestOf(record) {
  const metadata = record.metadata ?? {};
  const locale = record.locale ?? DEFAULT_LOCALE;
  const dimensions = record.dimensions ?? metadata.dimensions;
  const keep = (key) => metadata[key] === void 0 || metadata[key] === null ? {} : { [key]: metadata[key] };
  return {
    id: record.id,
    name: record.name,
    summary: record.description,
    defaultLocale: locale,
    ...record.tags?.length ? { tags: record.tags } : {},
    ...keep("pluginPolicy"),
    ...keep("pluginSettings"),
    ...keep("characterSchema"),
    ...keep("defaultViewMode"),
    ...keep("themeMusic"),
    ...keep("cover"),
    ...keep("accentColor"),
    ...dimensions && Object.keys(dimensions).length ? (
      // A translated world holds every language; a revision works on one.
      { dimensions: resolveWorldDimensionsLocale(dimensions, locale) }
    ) : {}
  };
}
async function manifestOfPackage(record, worldRoot) {
  const fromRecord = manifestOf(record);
  let written;
  try {
    written = parseYaml(
      await readFile(path.join(worldRoot, "world.yaml"), "utf-8")
    );
  } catch {
    return fromRecord;
  }
  if (!isEntry(written)) return fromRecord;
  const validation = validateWorldManifest(written, {
    ignoreUnknownRootFields: true
  });
  if (!validation.valid) return fromRecord;
  const {
    worldData: _worldData,
    dimensions: _dimensions,
    ...manifest
  } = validation.data;
  return {
    // A package that writes no `id` is named by its directory.
    id: record.id,
    ...manifest,
    ...fromRecord.dimensions ? { dimensions: fromRecord.dimensions } : {}
  };
}
function ownEditionManifest(manifest, locale) {
  return { ...manifest, defaultLocale: locale };
}
async function worldSectionsOf(record, worldRoot) {
  const content = worldRoot ? await contentFromFiles(record, worldRoot) : contentFromRecord(record);
  const manifest = worldRoot ? await manifestOfPackage(record, worldRoot) : manifestOf(record);
  const filled = Object.fromEntries(
    Object.entries(content).filter(([, items]) => items.length > 0)
  );
  return {
    yaml: stringifyYaml(manifest, { lineWidth: 0 }),
    lore: record.lore ?? "",
    ...Object.keys(filled).length ? { packageYaml: stringifyYaml(filled, { lineWidth: 0 }) } : {}
  };
}
export {
  ownEditionManifest,
  worldSectionsOf
};
