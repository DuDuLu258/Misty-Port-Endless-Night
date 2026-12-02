import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { DEFAULT_LOCALE, validateWorldManifest } from "@covel/shared";
import { worldHasData } from "./conventions.js";
import { loadWorldDataDescriptor } from "./descriptor.js";
import { findLocaleOverlays } from "./locale-overlays.js";
import { fileExists } from "./session-import/utils.js";
const MANIFEST_NOT_TEXT = /* @__PURE__ */ new Set([
  "author.name",
  "license",
  "accentColor"
]);
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const IDENTIFIER_KEYS = /* @__PURE__ */ new Set([
  "id",
  "ids",
  "key",
  "type",
  "kind",
  "category",
  "position",
  "strategy",
  "icon",
  "color",
  "status",
  "slot",
  "schema",
  "path",
  "to",
  "from",
  "source",
  "after",
  "format",
  "mime",
  "filename",
  "file",
  "characterId",
  "sceneId",
  "worldData",
  "defaultLocale",
  "preset",
  "plus",
  "packs",
  "requires",
  "version",
  "budgetClass",
  "owner"
]);
function isText(key, text, baseLocale) {
  if (!text.trim()) return false;
  if (/^(zh|ja|ko)([-_]|$)/i.test(baseLocale)) return CJK.test(text);
  if (IDENTIFIER_KEYS.has(key) || key.endsWith("Id") || key.endsWith("Ref"))
    return false;
  return new RegExp("\\p{L}", "u").test(text) && (/\s/.test(text.trim()) || new RegExp("^\\p{Lu}", "u").test(text));
}
function elementKey(items, keys) {
  if (items.length === 0) return void 0;
  return keys.find(
    (key) => items.every(
      (item) => item !== null && typeof item === "object" && !Array.isArray(item) && ["string", "number"].includes(
        typeof item[key]
      )
    )
  );
}
function pointerOf(steps) {
  return steps.map(
    (step, index) => typeof step === "string" ? `${index === 0 ? "" : "."}${step}` : "by" in step ? `[${step.by}=${step.value}]` : `[${step.index}]`
  ).join("");
}
function textUnits(source, baseLocale) {
  const units = [];
  const add = (steps, text) => {
    const pointer = pointerOf(steps);
    units.push({
      file: source.file,
      id: `${source.file}#${pointer}`,
      steps,
      pointer,
      text
    });
  };
  const walk = (value, steps, key) => {
    if (typeof value === "string") {
      if (source.notText?.has(pointerOf(steps))) return;
      if (isText(key, value, baseLocale)) add(steps, value);
      return;
    }
    if (Array.isArray(value)) {
      if (value.every((item) => typeof item === "string") && (key === "keys" || value.some((item) => isText(key, item, baseLocale)))) {
        value.forEach((item, index) => {
          if (key === "keys" ? item.trim() : new RegExp("\\p{L}", "u").test(item))
            add([...steps, { index }], item);
        });
        return;
      }
      const by = elementKey(value, source.arrayKeys);
      value.forEach(
        (item, index) => walk(
          item,
          [
            ...steps,
            by ? { by, value: item[by] } : { index }
          ],
          key
        )
      );
      return;
    }
    if (value === null || typeof value !== "object") return;
    const identity = steps.at(-1);
    for (const [name, child] of Object.entries(value)) {
      if (typeof identity === "object" && "by" in identity && name === identity.by)
        continue;
      walk(child, [...steps, name], name);
    }
  };
  walk(source.value, [], "");
  return units;
}
function dimensionUnits(source, baseLocale, blocked) {
  const units = [];
  const cjkBase = /^(zh|ja|ko)([-_]|$)/i.test(baseLocale);
  const add = (steps, text) => {
    if (typeof text !== "string") return;
    if (cjkBase ? !CJK.test(text) : !new RegExp("\\p{L}", "u").test(text)) return;
    const pointer = pointerOf(steps);
    units.push({
      file: source.file,
      id: `${source.file}#${pointer}`,
      steps,
      pointer,
      text
    });
  };
  const labels = (node, steps) => {
    if (node === null || typeof node !== "object" || Array.isArray(node))
      return;
    const schema = node;
    add([...steps, "title"], schema.title);
    const enumLabels = schema["x-enumLabels"];
    if (enumLabels !== null && typeof enumLabels === "object")
      for (const [member, label] of Object.entries(enumLabels))
        add([...steps, "x-enumLabels", member], label);
    if (schema.properties !== null && typeof schema.properties === "object")
      for (const [name, child] of Object.entries(schema.properties))
        labels(child, [...steps, "properties", name]);
    labels(schema.items, [...steps, "items"]);
    if (typeof schema.additionalProperties === "object")
      labels(schema.additionalProperties, [...steps, "additionalProperties"]);
  };
  const values = (node, value, steps) => {
    const schema = node !== null && typeof node === "object" ? node : {};
    if (typeof value === "string") {
      if (schema["x-i18n"] === true) add(steps, value);
      else if (!schema.enum && isText("", value, baseLocale))
        blocked.push(pointerOf(steps));
      return;
    }
    if (Array.isArray(value)) {
      const by = elementKey(value, source.arrayKeys);
      value.forEach(
        (item, index) => values(schema.items, item, [
          ...steps,
          by ? { by, value: item[by] } : { index }
        ])
      );
      return;
    }
    if (value === null || typeof value !== "object") return;
    const properties = schema.properties !== null && typeof schema.properties === "object" ? schema.properties : {};
    for (const [name, child] of Object.entries(value))
      values(
        properties[name] ?? (typeof schema.additionalProperties === "object" ? schema.additionalProperties : void 0),
        child,
        [...steps, name]
      );
  };
  if (source.value === null || typeof source.value !== "object") return units;
  for (const [id, definition] of Object.entries(source.value)) {
    if (definition === null || typeof definition !== "object") continue;
    const { name, description, updateRule, schema, initialValue } = definition;
    add([id, "name"], name);
    add([id, "description"], description);
    add([id, "updateRule"], updateRule);
    labels(schema, [id, "schema"]);
    values(schema, initialValue, [id, "initialValue"]);
  }
  return units;
}
function valueAt(root, steps) {
  let current = root;
  for (const step of steps) {
    if (current === null || typeof current !== "object") return void 0;
    if (typeof step === "string")
      current = current[step];
    else if (!Array.isArray(current)) return void 0;
    else if ("by" in step)
      current = current.find(
        (item) => item !== null && typeof item === "object" && item[step.by] === step.value
      );
    else current = current[step.index];
  }
  return current;
}
function buildOverlay(main, existing, translations, source, steps) {
  if (typeof main === "string") {
    const translated = translations.get(`${source.file}#${pointerOf(steps)}`);
    return translated ?? (typeof existing === "string" ? existing : void 0);
  }
  if (Array.isArray(main)) {
    const by = elementKey(main, source.arrayKeys);
    if (by) {
      const items2 = main.flatMap((item) => {
        const id = item[by];
        const previous = Array.isArray(existing) ? existing.find(
          (entry) => entry !== null && typeof entry === "object" && entry[by] === id
        ) : void 0;
        const overlay = buildOverlay(item, previous, translations, source, [
          ...steps,
          { by, value: id }
        ]);
        return overlay ? [{ [by]: id, ...overlay }] : [];
      });
      return items2.length > 0 ? items2 : void 0;
    }
    if (main.every((item) => typeof item === "string")) {
      if (Array.isArray(existing) && !main.some(
        (_, index) => translations.has(
          `${source.file}#${pointerOf([...steps, { index }])}`
        )
      ))
        return existing;
      const items2 = main.map(
        (item, index) => buildOverlay(
          item,
          Array.isArray(existing) ? existing[index] : void 0,
          translations,
          source,
          [...steps, { index }]
        )
      );
      const complete = items2.map((item, index) => item ?? main[index]);
      return items2.some((item) => item !== void 0) ? complete : void 0;
    }
    const items = main.map(
      (item, index) => buildOverlay(
        item,
        Array.isArray(existing) ? existing[index] : void 0,
        translations,
        source,
        [...steps, { index }]
      )
    );
    return items.some((item) => item !== void 0) ? items.map((item) => item ?? null) : void 0;
  }
  if (main === null || typeof main !== "object") return void 0;
  const result = {};
  const identity = steps.at(-1);
  for (const [name, child] of Object.entries(main)) {
    if (typeof identity === "object" && "by" in identity && name === identity.by)
      continue;
    const overlay = buildOverlay(
      child,
      existing !== null && typeof existing === "object" && !Array.isArray(existing) ? existing[name] : void 0,
      translations,
      source,
      [...steps, name]
    );
    if (overlay !== void 0) result[name] = overlay;
  }
  return Object.keys(result).length > 0 ? result : void 0;
}
function localeFileName(file, locale) {
  const parsed = path.parse(file);
  return path.join(parsed.dir, `${parsed.name}.${locale}${parsed.ext}`);
}
async function readStructured(worldDir, file) {
  const text = await readFile(path.join(worldDir, file), "utf-8");
  return file.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
}
async function worldFiles(worldDir) {
  const manifest = await readStructured(worldDir, "world.yaml");
  const validation = validateWorldManifest(manifest, {
    ignoreUnknownRootFields: true
  });
  const baseLocale = typeof manifest.defaultLocale === "string" ? manifest.defaultLocale : DEFAULT_LOCALE;
  const structured = [
    {
      file: "world.yaml",
      format: "yaml",
      arrayKeys: ["id"],
      value: manifest,
      notText: MANIFEST_NOT_TEXT
    }
  ];
  const prose = [];
  if (await fileExists(path.join(worldDir, "WORLD.md"))) prose.push("WORLD.md");
  const worldData = typeof manifest.worldData === "string" ? manifest.worldData : void 0;
  if (validation.valid && await worldHasData(worldDir, worldData)) {
    const descriptor = await loadWorldDataDescriptor({
      worldRoot: worldDir,
      worldDataPath: worldData,
      worldId: typeof manifest.id === "string" ? manifest.id : path.basename(worldDir)
    });
    for (const source of descriptor.sources) {
      const { kind, path: file, key, localeArrayKeys = [] } = source.descriptor;
      if (source.inlineValue !== void 0 || typeof file !== "string")
        continue;
      if (kind === "yaml" || kind === "json")
        structured.push({
          file,
          format: kind,
          arrayKeys: [
            .../* @__PURE__ */ new Set([...key ? [key] : [], "id", ...localeArrayKeys])
          ],
          value: await readStructured(worldDir, file),
          ...source.descriptor.to === "world:metadata.dimensions" ? { dimensions: true } : {}
        });
      else if (kind !== "media" && /\.(md|txt)$/.test(file)) prose.push(file);
    }
  }
  return { baseLocale, structured, prose };
}
async function overlayOf(worldDir, file, locale) {
  const overlays = await findLocaleOverlays(worldDir, file);
  return overlays.find((overlay) => overlay.locale === locale);
}
async function worldTranslationStatus(worldDir, locale) {
  const { baseLocale, structured, prose } = await worldFiles(worldDir);
  const files = [];
  for (const source of structured) {
    const blocked = [];
    const units = source.dimensions ? dimensionUnits(source, baseLocale, blocked) : textUnits(source, baseLocale);
    if (units.length === 0 && blocked.length === 0) continue;
    const overlay = await overlayOf(worldDir, source.file, locale);
    const translated = overlay ? await readStructured(worldDir, overlay.file) : void 0;
    const terms = [];
    const missing = [];
    for (const unit of units) {
      const target = valueAt(translated, unit.steps);
      const last = unit.steps.at(-1);
      const inTranslatedList = typeof last === "object" && "index" in last && Array.isArray(valueAt(translated, unit.steps.slice(0, -1)));
      if (inTranslatedList) continue;
      if (typeof target !== "string") missing.push(unit);
      else if (unit.text.length <= 40 && target !== unit.text)
        terms.push({ source: unit.text, target });
    }
    files.push({
      file: source.file,
      localeFile: overlay?.file ?? localeFileName(source.file, locale),
      total: units.length,
      missing,
      terms,
      ...blocked.length > 0 ? { notTranslatable: blocked } : {}
    });
  }
  for (const file of prose) {
    const overlay = await overlayOf(worldDir, file, locale);
    const text = await readFile(path.join(worldDir, file), "utf-8");
    files.push({
      file,
      localeFile: overlay?.file ?? localeFileName(file, locale),
      total: 1,
      terms: [],
      missing: overlay ? [] : [{ file, id: `${file}#`, steps: [], pointer: "", text, prose: true }]
    });
  }
  return { baseLocale, locale, files };
}
async function writeWorldTranslations(worldDir, locale, translations) {
  const { structured, prose } = await worldFiles(worldDir);
  const written = [];
  for (const source of structured) {
    if (![...translations.keys()].some((id) => id.startsWith(`${source.file}#`)))
      continue;
    const existing = await overlayOf(worldDir, source.file, locale);
    const overlay = buildOverlay(
      source.value,
      existing ? await readStructured(worldDir, existing.file) : void 0,
      translations,
      source,
      []
    );
    if (overlay === void 0) continue;
    const target = existing?.file ?? localeFileName(source.file, locale);
    await mkdir(path.dirname(path.join(worldDir, target)), { recursive: true });
    await writeFile(
      path.join(worldDir, target),
      source.format === "json" ? `${JSON.stringify(overlay, null, 2)}
` : stringifyYaml(overlay, { lineWidth: 0 })
    );
    written.push(target);
  }
  for (const file of prose) {
    const text = translations.get(`${file}#`);
    if (text === void 0) continue;
    const target = (await overlayOf(worldDir, file, locale))?.file ?? localeFileName(file, locale);
    await writeFile(path.join(worldDir, target), `${text.trimEnd()}
`);
    written.push(target);
  }
  return written;
}
export {
  worldTranslationStatus,
  writeWorldTranslations
};
