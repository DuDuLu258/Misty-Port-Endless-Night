import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  extractGlossary,
  translateTexts
} from "@covel/create";
import { canonicalizeLocale } from "@covel/shared";
import {
  worldTranslationStatus,
  writeWorldTranslations
} from "./locale-tooling.js";
const NAME_FIELDS = /* @__PURE__ */ new Set([
  "name",
  "displayName",
  "title",
  "aliases",
  "label",
  "leader",
  "headquarters",
  "era",
  "giver"
]);
async function untranslatedWorldTexts(worldDir, locale) {
  const state = await worldTranslationStatus(worldDir, locale);
  const units = [];
  const names = /* @__PURE__ */ new Set();
  const glossary = {};
  for (const file of state.files) {
    for (const term of file.terms) glossary[term.source] ??= term.target;
    for (const unit of file.missing) {
      const field = unit.pointer.replace(/(\[[^\]]*\])+$/, "").split(".").at(-1);
      units.push({
        id: unit.id,
        text: unit.text,
        ...unit.prose ? {} : { note: field }
      });
      if (!unit.prose && NAME_FIELDS.has(field ?? "") && unit.text.length <= 40)
        names.add(unit.id);
    }
  }
  return { from: state.baseLocale, units, names, glossary };
}
async function prepareWorldTranslation(options) {
  const { worldDir, locale, llm } = options;
  const signal = options.signal ?? new AbortController().signal;
  const { from, units, names, glossary } = await untranslatedWorldTexts(
    worldDir,
    locale
  );
  if (units.length === 0)
    return {
      from,
      total: 0,
      translated: 0,
      translations: /* @__PURE__ */ new Map(),
      failed: []
    };
  const model = {
    ...options.model ? { model: options.model } : {},
    idleTimeoutMs: options.idleTimeoutMs
  };
  const long = units.filter((unit) => unit.text.length > 1500);
  const short = units.filter((unit) => unit.text.length <= 1500);
  const lore = await readFile(path.join(worldDir, "WORLD.md"), "utf-8").catch(
    () => ""
  );
  const nameTexts = [
    ...new Set(
      short.filter((unit) => names.has(unit.id)).map((unit) => unit.text)
    )
  ];
  options.onProgress?.("glossary", 0, 1);
  Object.assign(
    glossary,
    await extractGlossary({
      llm,
      ...model,
      signal,
      text: `${nameTexts.join("\n")}

${lore}`,
      from,
      to: locale,
      known: glossary
    })
  );
  options.onProgress?.("glossary", 1, 1);
  const translations = {};
  const failed = [];
  for (const [step, batch, batchSize] of [
    ["names", short.filter((unit) => names.has(unit.id)), 40],
    ["texts", short.filter((unit) => !names.has(unit.id)), 30],
    ["long texts", long, 1]
  ]) {
    if (batch.length === 0) continue;
    const result = await translateTexts({
      llm,
      ...model,
      signal,
      units: batch,
      from,
      to: locale,
      context: "content of a world for a text role-playing game: names, descriptions, rules and story text. Translate names of people and places in the way a published translation would",
      glossary,
      batchSize,
      onProgress: (done, total) => options.onProgress?.(step, done, total)
    });
    Object.assign(translations, result.translations);
    failed.push(...result.failed);
    if (step === "names")
      for (const unit of batch) {
        const target = result.translations[unit.id];
        if (target && target !== unit.text) glossary[unit.text] ??= target;
      }
  }
  return {
    from,
    total: units.length,
    translated: Object.keys(translations).length,
    translations: new Map(Object.entries(translations)),
    failed
  };
}
async function translateWorldPackage(options) {
  const { translations, ...result } = await prepareWorldTranslation(options);
  const written = await writeWorldTranslations(
    options.worldDir,
    options.locale,
    translations
  );
  return { ...result, written };
}
async function ensureWorldEdition(worldDir, locale) {
  const wanted = canonicalizeLocale(locale) ?? locale;
  for (const file2 of [`world.${wanted}.yaml`, `WORLD.${wanted}.md`])
    if (await stat(path.join(worldDir, file2)).catch(() => void 0))
      return void 0;
  const file = `world.${wanted}.yaml`;
  await writeFile(path.join(worldDir, file), "{}\n");
  return file;
}
export {
  ensureWorldEdition,
  prepareWorldTranslation,
  translateWorldPackage,
  untranslatedWorldTexts
};
