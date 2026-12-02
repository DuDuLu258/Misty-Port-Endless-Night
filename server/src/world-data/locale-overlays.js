import { compareText } from "@covel/shared";
import {
  DEFAULT_LOCALE,
  applyLocaleOverlay,
  canonicalizeLocale,
  isKnownLocale,
  localeLanguage
} from "@covel/shared";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { resolveContainedPath } from "./safe-path.js";
function parseStructured(file, text) {
  return file.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
}
function exactLocaleFor(tag, declared) {
  const lower = tag.toLowerCase();
  if (declared.some((locale) => locale.toLowerCase() === lower))
    return void 0;
  return declared.find(
    (locale) => locale.toLowerCase() !== lower && localeLanguage(locale) === lower
  );
}
function misnamedLocaleMessage(item) {
  return `\`${path.basename(item.file)}\` names its language as "${item.tag}", but the world's edition is "${item.exact}"`;
}
const BARE_LANGUAGE_FILE = /^(.+)\.([A-Za-z]{2,3})\.(md|ya?ml|json)$/;
const MAX_SCANNED_FILES = 5e3;
async function findMisnamedLocaleFiles(worldDir, declared) {
  const found = [];
  let scanned = 0;
  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(path.join(worldDir, directory), {
        withFileTypes: true
      });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => compareText(a.name, b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(relative);
        continue;
      }
      if (!entry.isFile() || ++scanned > MAX_SCANNED_FILES) continue;
      const match = BARE_LANGUAGE_FILE.exec(entry.name);
      if (!match) continue;
      const [, name, tag, extension] = match;
      if (!isKnownLocale(tag)) continue;
      const exact = exactLocaleFor(tag, declared);
      if (!exact) continue;
      found.push({
        file: relative,
        tag,
        exact,
        renamed: path.join(directory, `${name}.${exact}.${extension}`)
      });
    }
  }
  await visit("");
  return found;
}
async function findLocaleOverlays(root, relativePath, declared) {
  const parsed = path.parse(relativePath);
  const directory = await resolveContainedPath(root, parsed.dir || ".", {
    rejectSymlinks: true
  });
  if (!directory) return [];
  let names;
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    if (!name.startsWith(`${parsed.name}.`) || !name.endsWith(parsed.ext) || name === parsed.base)
      continue;
    const tag = name.slice(
      parsed.name.length + 1,
      name.length - parsed.ext.length
    );
    const locale = canonicalizeLocale(tag);
    if (!locale || !isKnownLocale(locale)) continue;
    if (declared && exactLocaleFor(tag, declared)) continue;
    const file = path.join(parsed.dir, name);
    const resolved = await resolveContainedPath(root, file, {
      rejectSymlinks: true
    });
    if (resolved) found.push({ locale, path: resolved, file });
  }
  return found.sort((a, b) => compareText(a.locale, b.locale));
}
function pickLocaleOverlay(overlays, locale) {
  const wanted = canonicalizeLocale(locale)?.toLowerCase();
  return wanted ? overlays.find((overlay) => overlay.locale.toLowerCase() === wanted) : void 0;
}
async function compileLocaleOverlays(args) {
  const overlays = await findLocaleOverlays(
    args.root,
    args.relativePath,
    args.declared
  );
  const issues = [];
  let value = args.base;
  for (const overlay of overlays) {
    let parsed;
    try {
      parsed = parseStructured(
        overlay.path,
        await readFile(overlay.path, "utf-8")
      );
    } catch (error) {
      issues.push({
        file: overlay.file,
        path: "(root)",
        message: `cannot be parsed: ${error instanceof Error ? error.message : String(error)}`
      });
      continue;
    }
    const merged = applyLocaleOverlay(value, parsed, {
      mode: "compile",
      locale: overlay.locale,
      baseLocale: args.baseLocale ?? DEFAULT_LOCALE,
      arrayKey: args.arrayKey
    });
    value = merged.value;
    issues.push(
      ...merged.issues.map((issue) => ({ ...issue, file: overlay.file }))
    );
  }
  return { value, overlays, issues };
}
const EDITION_FILE = /^(?:world\.(.+)\.yaml|WORLD\.(.+)\.md)$/;
async function worldEditionLocales(worldDir, defaultLocale) {
  let names = [];
  try {
    names = await readdir(worldDir);
  } catch {
  }
  const own = canonicalizeLocale(defaultLocale);
  const found = /* @__PURE__ */ new Set();
  for (const name of names) {
    const match = EDITION_FILE.exec(name);
    const locale = canonicalizeLocale(match?.[1] ?? match?.[2]);
    if (locale && isKnownLocale(locale) && locale !== own) found.add(locale);
  }
  const all = [...own ? [own] : [], ...found];
  const languageOfAnother = (locale) => all.some(
    (other) => other.toLowerCase() !== locale.toLowerCase() && localeLanguage(other) === locale.toLowerCase()
  );
  return [
    ...own ? [own] : [],
    ...[...found].filter((locale) => !languageOfAnother(locale)).sort(compareText)
  ];
}
async function readWorldManifestSource(worldDir) {
  const base = parseYaml(
    await readFile(path.join(worldDir, "world.yaml"), "utf-8")
  );
  const baseLocale = base !== null && typeof base === "object" && typeof base.defaultLocale === "string" ? base.defaultLocale : void 0;
  const editions = await worldEditionLocales(worldDir, baseLocale);
  const compiled = await compileLocaleOverlays({
    root: worldDir,
    relativePath: "world.yaml",
    base,
    baseLocale,
    declared: editions
  });
  return {
    raw: withDirectoryId(compiled.value, worldDir),
    base,
    overlays: compiled.overlays,
    issues: compiled.issues,
    editions
  };
}
function withDirectoryId(manifest, worldDir) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest) || manifest.id !== void 0)
    return manifest;
  return { id: path.basename(worldDir), ...manifest };
}
export {
  compileLocaleOverlays,
  findLocaleOverlays,
  findMisnamedLocaleFiles,
  misnamedLocaleMessage,
  pickLocaleOverlay,
  readWorldManifestSource
};
