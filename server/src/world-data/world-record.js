import {
  WORLD_LOCALIZED_TEXT_KEY,
  WORLD_PACKAGE_INFO_KEY,
  packageInfoOf,
  resolveI18nText
} from "@covel/shared";
function worldRecordFromManifest(manifest, lore, metadata = {}, now = (/* @__PURE__ */ new Date()).toISOString()) {
  const locale = manifest.defaultLocale;
  const dimensions = manifest.dimensions;
  const isLocaleMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const localizedText = {
    ...isLocaleMap(manifest.name) ? { name: manifest.name } : {},
    ...isLocaleMap(manifest.summary) ? { description: manifest.summary } : {}
  };
  const packageInfo = packageInfoOf(manifest);
  return {
    id: manifest.id,
    name: resolveI18nText(
      manifest.name,
      locale
    ) ?? "",
    description: resolveI18nText(
      manifest.summary,
      locale
    ) ?? "",
    lore: lore || void 0,
    tags: manifest.tags,
    locale,
    metadata: {
      dimensions: dimensions && Object.keys(dimensions).length ? dimensions : void 0,
      pluginPolicy: manifest.pluginPolicy,
      pluginSettings: manifest.pluginSettings,
      worldDataPath: manifest.worldData,
      characterSchema: manifest.characterSchema,
      ...manifest.defaultViewMode ? { defaultViewMode: manifest.defaultViewMode } : {},
      ...manifest.themeMusic ? { themeMusic: manifest.themeMusic } : {},
      ...manifest.cover ? { cover: manifest.cover } : {},
      ...manifest.accentColor ? { accentColor: manifest.accentColor } : {},
      ...Object.keys(localizedText).length ? { [WORLD_LOCALIZED_TEXT_KEY]: localizedText } : {},
      // Version and credits, for the world's cards.
      ...packageInfo ? { [WORLD_PACKAGE_INFO_KEY]: packageInfo } : {},
      ...metadata
    },
    createdAt: now,
    updatedAt: now
  };
}
export {
  worldRecordFromManifest
};
