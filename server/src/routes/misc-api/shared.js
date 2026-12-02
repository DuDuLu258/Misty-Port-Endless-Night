import { relative } from "node:path";
import { DEFAULT_LOCALE, resolveI18nText } from "@covel/shared";
function textValue(value, locale = DEFAULT_LOCALE) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const localized = Object.fromEntries(
      Object.entries(value).filter(
        (entry) => typeof entry[1] === "string"
      )
    );
    return resolveI18nText(localized, locale) ?? "";
  }
  return "";
}
function docPathFromAbsolute(pluginsDir, absolutePath) {
  return `plugins/${relative(pluginsDir, absolutePath).replace(/\\/g, "/")}`;
}
function isStoryRuntime(manifest) {
  return manifest.outputKind === "story";
}
export {
  docPathFromAbsolute,
  isStoryRuntime,
  textValue
};
