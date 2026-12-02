import { isRecord } from "../lib/is-record.js";
import {
  compareText,
  DEFAULT_LOCALE,
  estimateTokens,
  isValidPluginSetting,
  applyLocaleOverlay,
  findInlineLocaleMaps,
  narratorLore,
  narratorOnlyLoreIssues,
  validateWorldManifest,
  parseWorldDataTarget
} from "@covel/shared";
import { readFile, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { createEventBus } from "@covel/events";
import { BUILTIN_PLUGIN_PACKS } from "../config/plugin-packs.js";
import { WORLD_LORE_TOKEN_BUDGET, fitWorldLore } from "@covel/context";
import { discoverAndRegisterPlugins } from "../routes/api/bootstrap/plugin-discovery.js";
import { resolveLocaleFilePath } from "../world-seed-loader.js";
import { buildPluginSummary } from "../lib/plugin-descriptor.js";
import { resolveSessionPluginPlan } from "../routes/api/session/plugins.js";
import { worldPluginPlan } from "../routes/api/worlds/plugin-plan.js";
import {
  characterBlockRoutes,
  conventionCollisionDiagnostics,
  conventionCollisions,
  conventionsOfPlugins,
  setWorldDataConventions,
  worldHasData
} from "./conventions.js";
import {
  descriptorSourcePaths,
  loadWorldDataDescriptor
} from "./descriptor.js";
import {
  checkWorldRecords
} from "./record-checks.js";
import {
  findLocaleOverlays,
  findMisnamedLocaleFiles,
  misnamedLocaleMessage,
  readWorldManifestSource
} from "./locale-overlays.js";
import { worldTranslationStatus } from "./locale-tooling.js";
import { preflightWorldDataForSession } from "./session-import.js";
import { readEffectiveDimensions } from "./session-import/dimensions.js";
import { fileExists, sourceItems } from "./session-import/utils.js";
import { readWorldDataSource } from "./source-reader.js";
import { resolveWorldCover, resolveWorldThemeMusic } from "./gallery.js";
import { loadWorldDataSummary } from "./world-load.js";
const NO_OVERRIDES_HOME = path.join(tmpdir(), "covel-validate-no-overrides");
async function loadPluginCatalogue(pluginsDirs) {
  const merged = /* @__PURE__ */ new Map();
  for (const pluginsDir of pluginsDirs) {
    const { registry } = await discoverAndRegisterPlugins({
      pluginsDir,
      eventBus: createEventBus()
    });
    for (const [id, entry] of registry.getAll())
      if (!merged.has(id)) merged.set(id, entry);
  }
  return { get: (id) => merged.get(id), getAll: () => merged };
}
function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}
function closestName(name, known) {
  let best;
  for (const candidate of known) {
    const distance = editDistance(name, candidate);
    if (!best || distance < best.distance) best = { name: candidate, distance };
  }
  const limit = Math.max(1, Math.floor(name.length / 4));
  return best && best.distance <= limit ? best.name : void 0;
}
const CONSTANT_LORE_TOKEN_WARNING = 2e3;
const DIMENSION_TOKEN_WARNING = 8e3;
function declaredLocales(manifest) {
  return manifest.editions;
}
async function checkEditions(worldDir, manifest) {
  const diagnostics = [];
  for (const locale of manifest.editions) {
    if (locale === manifest.defaultLocale) continue;
    let status;
    try {
      status = await worldTranslationStatus(worldDir, locale);
    } catch {
      continue;
    }
    const total = status.files.reduce((sum, file) => sum + file.total, 0);
    const missing = status.files.filter((file) => file.missing.length > 0);
    const count = missing.reduce((sum, file) => sum + file.missing.length, 0);
    if (count === 0) continue;
    diagnostics.push({
      level: "warning",
      code: "edition-incomplete",
      file: missing[0].file,
      locales: [locale],
      message: `the ${locale} edition lacks ${count} of ${total} texts (${missing.slice(0, 3).map((file) => `${file.file}: ${file.missing.length}`).join(
        ", "
      )}); a ${locale} session reads them in ${manifest.defaultLocale}`,
      hint: `Run \`pnpm i18n status ${path.basename(worldDir)} --locale ${locale} --missing\` to list them and \`pnpm i18n translate\` to fill them. A world has a ${locale} edition while it has \`world.${locale}.yaml\` or \`WORLD.${locale}.md\`.`
    });
  }
  return diagnostics;
}
async function checkThemeMusic(worldDir, manifest) {
  if (!manifest.themeMusic) return [];
  if (await resolveWorldThemeMusic({ worldRoot: worldDir })) return [];
  return [
    {
      level: "error",
      code: "theme-music",
      file: manifest.themeMusic,
      message: `\`themeMusic\` names "${manifest.themeMusic}", which the world list cannot play`,
      hint: "Name an existing `.mp3` or `.wav` file one directory under `media/`, such as `media/music/theme.mp3`, of at most 20 MB."
    }
  ];
}
async function checkLocaleFileNames(worldDir, manifest) {
  return (await findMisnamedLocaleFiles(worldDir, declaredLocales(manifest))).map((item) => ({
    level: "error",
    code: "locale-file-name",
    file: item.file,
    locales: [item.exact],
    message: misnamedLocaleMessage(item),
    hint: `Rename it to \`${item.renamed}\`. A translation file names the locale of its edition exactly.`
  }));
}
async function checkCover(worldDir, manifest) {
  if (!manifest.cover) return [];
  if (await resolveWorldCover({ worldRoot: worldDir })) return [];
  return [
    {
      level: "error",
      code: "cover",
      file: manifest.cover,
      message: `\`cover\` names "${manifest.cover}", which the app cannot show`,
      hint: "Name an existing `.png`, `.jpg` or `.webp` file one directory under `media/`, such as `media/gallery/world-cover.webp`, of at most 20 MB."
    }
  ];
}
const NARRATOR_ONLY_ISSUE_MESSAGES = {
  unclosed: "this narrator-only block has no closing line; the player sees nothing from here to the end of the file",
  unopened: "this line closes a narrator-only block, but none is open",
  nested: "this line opens a narrator-only block inside one that is already open",
  unrecognized: "this comment names narrator-only but is not one of the two marker lines; it is read as the opening line"
};
async function checkLore(worldDir, manifest) {
  const diagnostics = [];
  const locales = declaredLocales(manifest);
  const missing = [];
  for (const locale of locales) {
    const file = await resolveLocaleFilePath(worldDir, "WORLD.md", locale);
    if (!file) missing.push(locale);
    else {
      const written = await readFile(file, "utf8");
      for (const issue of narratorOnlyLoreIssues(written))
        diagnostics.push({
          level: "warning",
          code: "lore-narrator-only",
          file: path.relative(worldDir, file),
          pointer: `line ${issue.line}`,
          locales: [locale],
          message: NARRATOR_ONLY_ISSUE_MESSAGES[issue.kind],
          hint: "Put `<!-- narrator-only -->` on a line of its own before the part, and `<!-- /narrator-only -->` on a line of its own after it."
        });
      const lore = fitWorldLore(narratorLore(written));
      if (lore.truncated)
        diagnostics.push({
          level: "warning",
          code: "prompt-size",
          file: path.relative(worldDir, file),
          locales: [locale],
          message: `WORLD.md is about ${lore.tokens} tokens; the story context includes the first ${WORLD_LORE_TOKEN_BUDGET}.`,
          hint: "Keep essential setting instructions here; move situational facts into selective lorebook entries."
        });
    }
  }
  if (missing.length > 0)
    diagnostics.push({
      level: "error",
      code: "lore-missing",
      file: "WORLD.md",
      locales: missing,
      message: `no lore file for declared locale ${missing.join(", ")}; those sessions start with empty lore`,
      hint: "Add `WORLD.md`, or a `WORLD.<locale>.md` for each declared locale."
    });
  else if (!await fileExists(path.join(worldDir, "WORLD.md")))
    diagnostics.push({
      level: "warning",
      code: "lore-fallback-missing",
      file: "WORLD.md",
      message: `\`WORLD.md\` is missing; a session in any locale other than ${locales.join(", ")} starts with empty lore`,
      hint: "Rename the default-locale lore file to `WORLD.md`; it is the fallback for every locale."
    });
  return diagnostics;
}
const DEFAULT_CHARACTER_TYPES = ["npc", "companion"];
function checkDefaultValues(written) {
  const types = written && typeof written === "object" && !Array.isArray(written) ? written.characterSchema?.types : void 0;
  if (!Array.isArray(types) || types.length !== DEFAULT_CHARACTER_TYPES.length || !DEFAULT_CHARACTER_TYPES.every((type) => types.includes(type)))
    return [];
  return [
    {
      level: "warning",
      code: "default-value",
      file: "world.yaml",
      pointer: "characterSchema.types",
      message: "this is the default value: `npc` and `companion`",
      hint: "Leave `types` out; write it only for other character types."
    }
  ];
}
function checkPluginReferences(manifest, catalogue, strict) {
  const diagnostics = [];
  const known = [...catalogue.getAll().keys()];
  const policy = manifest.pluginPolicy;
  const packIds = BUILTIN_PLUGIN_PACKS.map((pack) => pack.id);
  const preset = policy?.preset;
  if (preset && !packIds.includes(preset))
    diagnostics.push({
      level: "error",
      code: "unknown-preset",
      file: "world.yaml",
      pointer: "pluginPolicy.preset",
      message: `Unknown plugin pack "${preset}"`,
      hint: `Choose a built-in pack: ${packIds.join(", ")}.`
    });
  policy?.packs?.forEach((id, index) => {
    if (packIds.includes(id)) return;
    diagnostics.push({
      level: "error",
      code: "unknown-pack",
      file: "world.yaml",
      pointer: `pluginPolicy.packs[${index}]`,
      message: `Unknown plugin pack "${id}"`,
      hint: `Choose a built-in pack: ${packIds.join(", ")}.`
    });
  });
  if (preset && policy?.packs && !policy.packs.includes(preset))
    diagnostics.push({
      level: "error",
      code: "preset-not-offered",
      file: "world.yaml",
      pointer: "pluginPolicy.preset",
      message: `the preset "${preset}" is not one of the packs \`packs\` offers`,
      hint: "Add the preset to `packs`, or remove `packs` to offer every built-in pack."
    });
  if (policy?.pitch && !preset)
    diagnostics.push({
      level: "warning",
      code: "pitch-without-preset",
      file: "world.yaml",
      pointer: "pluginPolicy.pitch",
      message: "`pitch` presents the preset pack, and this world names none",
      hint: "Add `preset`, or remove `pitch`."
    });
  policy?.plus?.forEach((id, index) => {
    const entry = catalogue.get(id);
    if (entry?.packageManifest?.plugin?.kind !== "core") return;
    diagnostics.push({
      level: "warning",
      code: "default-value",
      file: "world.yaml",
      pointer: `pluginPolicy.plus[${index}]`,
      message: `"${id}" is a \`kind: core\` plugin, which every session has already`,
      hint: "Remove it from `plus`."
    });
  });
  const references = [];
  policy?.plus?.forEach(
    (id, index) => references.push({ id, pointer: `pluginPolicy.plus[${index}]` })
  );
  for (const id of Object.keys(manifest.pluginSettings ?? {}))
    references.push({ id, pointer: `pluginSettings.${id}` });
  for (const { id, pointer } of references) {
    if (catalogue.get(id)) continue;
    const suggestion = closestName(id, known);
    diagnostics.push({
      // A near miss is a typo. Otherwise the plugin may simply live outside
      // the scanned directories.
      level: suggestion || strict ? "error" : "warning",
      code: "unknown-plugin",
      file: "world.yaml",
      pointer,
      message: `plugin "${id}" is not in the scanned plugin directories`,
      hint: suggestion ? `Did you mean "${suggestion}"?` : "A session lists it as missing. Pass its directory with `--plugins` when it is a community plugin."
    });
  }
  for (const [pluginId, settings] of Object.entries(
    manifest.pluginSettings ?? {}
  )) {
    const specs = catalogue.get(pluginId)?.packageManifest?.plugin?.contributes?.settings ?? [];
    const declared = specs.map((setting) => setting.key);
    if (!catalogue.get(pluginId)) continue;
    for (const key of Object.keys(settings)) {
      const spec = specs.find((setting) => setting.key === key);
      if (spec) {
        if (!isValidPluginSetting(settings[key], spec))
          diagnostics.push({
            level: "error",
            code: "invalid-setting",
            file: "world.yaml",
            pointer: `pluginSettings.${pluginId}.${key}`,
            message: `Value does not satisfy the ${spec.type} setting declared by ${pluginId}`,
            hint: `Use a value allowed by this setting's type, range and options. Default: ${JSON.stringify(spec.default)}.`
          });
        continue;
      }
      const suggestion = closestName(key, declared);
      diagnostics.push({
        level: "warning",
        code: "unknown-setting",
        file: "world.yaml",
        pointer: `pluginSettings.${pluginId}.${key}`,
        message: `plugin "${pluginId}" declares no setting "${key}"; the value is ignored`,
        hint: suggestion ? `Did you mean "${suggestion}"?` : declared.length > 0 ? `Declared settings: ${declared.join(", ")}.` : "This plugin declares no settings."
      });
    }
  }
  const provided = /* @__PURE__ */ new Set();
  for (const [, entry] of catalogue.getAll())
    for (const provision of entry.packageManifest?.plugin?.provides ?? [])
      provided.add(
        typeof provision === "string" ? provision : provision.contract
      );
  manifest.pluginPolicy?.requires?.forEach((contract, index) => {
    if (provided.has(contract)) return;
    const suggestion = closestName(contract, provided);
    diagnostics.push({
      level: suggestion || strict ? "error" : "warning",
      code: "unprovided-contract",
      file: "world.yaml",
      pointer: `pluginPolicy.requires[${index}]`,
      message: `no scanned plugin provides contract "${contract}"; session creation fails without a provider`,
      hint: suggestion ? `Did you mean "${suggestion}"?` : void 0
    });
  });
  return diagnostics;
}
function knownDataContracts(catalogue) {
  const contracts = /* @__PURE__ */ new Set();
  for (const [, entry] of catalogue.getAll()) {
    const plugin = entry.packageManifest?.plugin;
    for (const contract of Object.keys(plugin?.contracts ?? {}))
      contracts.add(contract);
    for (const declaration of Object.values(plugin?.contributes?.data ?? {}))
      for (const contract of declaration.accepts ?? []) contracts.add(contract);
  }
  return contracts;
}
function sourceContracts(source) {
  const contracts = [];
  for (const uri of [source.descriptor.to, source.descriptor.indexTo]) {
    const target = uri ? parseWorldDataTarget(uri) : null;
    if (target?.kind === "contract-data") contracts.push(target.contract);
  }
  if (source.descriptor.schema?.startsWith("contract:"))
    contracts.push(source.descriptor.schema.slice("contract:".length));
  return [...new Set(contracts)];
}
function listSome(values) {
  const shown = values.slice(0, 5).join(", ");
  return values.length > 5 ? `${shown} and ${values.length - 5} more` : shown;
}
function inlineLocaleMapDiagnostics(file, value, defaultLocale, sourceId) {
  const found = findInlineLocaleMaps(value, defaultLocale ?? DEFAULT_LOCALE);
  if (found.length === 0) return [];
  const parsed = path.parse(file);
  return [
    {
      level: "error",
      code: "inline-locale-map",
      file,
      ...sourceId ? { sourceId } : {},
      pointer: found[0].path,
      message: `${found.length} text${found.length === 1 ? " is" : "s are"} written as a locale map, at ${listSome(found.map((item) => item.path))}`,
      hint: `Write one language here and put each translation in \`${parsed.name}.<locale>${parsed.ext}\`, with the same keys and ids.`
    }
  ];
}
function overlayDiagnostics(issues, sourceId) {
  return issues.map((issue) => ({
    level: "warning",
    code: "locale-overlay",
    file: issue.file,
    ...sourceId ? { sourceId } : {},
    pointer: issue.path,
    message: `${issue.path} ${issue.message}; this translation is ignored`,
    hint: "A locale file may only translate text that the main file has, under the same keys and ids."
  }));
}
const CJK_TEXT = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
function cjkTextPaths(value, at = "") {
  if (typeof value === "string") return CJK_TEXT.test(value) ? [at] : [];
  if (Array.isArray(value))
    return value.flatMap(
      (item, index) => cjkTextPaths(item, `${at}[${index}]`)
    );
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(
    ([key, child]) => cjkTextPaths(child, at ? `${at}.${key}` : key)
  );
}
function localeScriptDiagnostics(file, locale, value, sourceId) {
  if (/^(zh|ja|ko)([-_]|$)/i.test(locale)) return [];
  const paths = cjkTextPaths(value);
  if (paths.length === 0) return [];
  return [
    {
      level: "warning",
      code: "locale-script",
      file,
      sourceId,
      pointer: paths[0],
      message: `${paths.length} text(s) in this ${locale} file hold Chinese, Japanese or Korean characters (${paths.slice(0, 3).join(", ")})`,
      hint: "A locale file holds text in its own language. Translate the text, or remove words that belong to another language."
    }
  ];
}
function untranslatedTriggerKeyPaths(main, localized, arrayKeys, at = "") {
  if (main === localized) return [];
  if (Array.isArray(main) && Array.isArray(localized)) {
    const key = arrayKeys.find(
      (name) => main.every(
        (item) => isRecord(item) && (typeof item[name] === "string" || typeof item[name] === "number")
      )
    );
    return main.flatMap(
      (item, index) => untranslatedTriggerKeyPaths(
        item,
        localized[index],
        arrayKeys,
        `${at}[${key && isRecord(item) ? `${key}=${String(item[key])}` : index}]`
      )
    );
  }
  if (!isRecord(main) || !isRecord(localized)) return [];
  const fieldPath = (name) => at ? `${at}.${name}` : name;
  const missing = (main.kind === "triggered" || main.strategy === "selective") && Array.isArray(main.keys) && main.keys.some((key) => typeof key === "string" && key.trim()) && localized.keys === main.keys && ["content", "title"].some(
    (field) => typeof localized[field] === "string" && localized[field] !== main[field]
  );
  return [
    ...missing ? [fieldPath("keys")] : [],
    ...Object.entries(main).flatMap(
      ([name, value]) => untranslatedTriggerKeyPaths(
        value,
        localized[name],
        arrayKeys,
        fieldPath(name)
      )
    )
  ];
}
async function checkLocaleFiles(worldDir, manifest, sources) {
  const diagnostics = [];
  for (const source of sources) {
    const { kind } = source.descriptor;
    if (source.inlineValue !== void 0 || kind !== "json" && kind !== "yaml")
      continue;
    const main = await readWorldDataSource(source);
    if (!main.path || main.value === void 0) continue;
    const file = path.relative(worldDir, main.path);
    const target = parseWorldDataTarget(source.descriptor.to);
    if (target?.kind === "lorebook" || target?.kind === "contract-data" && target.lorebook) {
      const records = Array.isArray(main.value) ? main.value : Object.values(
        main.value && typeof main.value === "object" ? main.value : {}
      );
      const constantSize = records.reduce((total, row) => {
        if (!row || typeof row !== "object") return total;
        const entry = row;
        return entry.enabled !== false && entry.strategy !== "selective" && entry.kind !== "triggered" && typeof entry.content === "string" ? total + estimateTokens(entry.content) : total;
      }, 0);
      if (constantSize > CONSTANT_LORE_TOKEN_WARNING)
        diagnostics.push({
          level: "warning",
          code: "prompt-size",
          file,
          sourceId: source.id,
          message: `Constant lorebook entries contribute about ${constantSize} tokens to every turn.`,
          hint: "Use selective entries with keys for situational lore, and avoid duplicating character profiles."
        });
    }
    diagnostics.push(
      ...inlineLocaleMapDiagnostics(
        file,
        main.value,
        manifest.defaultLocale,
        source.id
      )
    );
    for (const overlay of await findLocaleOverlays(
      source.pathOrigin.descriptorRoot,
      source.descriptor.path
    )) {
      let parsed;
      try {
        const text = await readFile(overlay.path, "utf-8");
        parsed = kind === "json" ? JSON.parse(text) : parseYaml(text);
      } catch {
        continue;
      }
      diagnostics.push(
        ...localeScriptDiagnostics(
          path.relative(worldDir, overlay.path),
          overlay.locale,
          parsed,
          source.id
        )
      );
      const arrayKeys = [
        source.descriptor.key ?? "id",
        "id",
        ...source.descriptor.localeArrayKeys ?? []
      ];
      const localized = applyLocaleOverlay(main.value, parsed, {
        mode: "resolve",
        locale: overlay.locale,
        baseLocale: manifest.defaultLocale ?? DEFAULT_LOCALE,
        arrayKey: arrayKeys
      });
      diagnostics.push(
        ...overlayDiagnostics(
          localized.issues.map((issue) => ({
            ...issue,
            file: path.relative(worldDir, overlay.path)
          })),
          source.id
        ),
        ...untranslatedTriggerKeyPaths(
          main.value,
          localized.value,
          arrayKeys
        ).map((pointer) => ({
          level: "warning",
          code: "locale-trigger-keys",
          file: path.relative(worldDir, overlay.path),
          sourceId: source.id,
          pointer,
          locales: [overlay.locale],
          message: `This entry translates its text into ${overlay.locale} but still matches the original trigger words.`,
          hint: `Add a translated \`keys\` list for this entry in \`${overlay.file}\`, using words a player would write in ${overlay.locale}.`
        }))
      );
    }
  }
  return diagnostics;
}
async function unclaimedDataFiles(worldDir, manifest, sources) {
  const claimed = /* @__PURE__ */ new Set([
    ...sources.map((source) => source.descriptor.path),
    // Framework preview and art-authoring manifests are not session imports.
    "media/gallery.json",
    "media/portraits.json",
    "media/scenes.json"
  ]);
  if (manifest.worldData) claimed.add(manifest.worldData);
  for (const source of sources) {
    const schema = source.descriptor.schema;
    if (schema && !schema.includes(":")) claimed.add(schema);
  }
  if (manifest.themeMusic) claimed.add(manifest.themeMusic);
  if (manifest.cover) claimed.add(manifest.cover);
  const directories = sources.filter((source) => source.descriptor.kind === "media").map((source) => source.descriptor.path.replace(/\/$/, "") + "/");
  directories.push("media/gallery/");
  const diagnostics = [];
  async function visit(directory) {
    const entries = await readdir(path.join(worldDir, directory), {
      withFileTypes: true
    }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => compareText(a.name, b.name))) {
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        await visit(file);
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith(".") || /^readme(?:\.[^.]+)?\.md$/i.test(entry.name))
        continue;
      if (claimed.has(file) || directories.some((prefix) => file.startsWith(prefix)))
        continue;
      const base = file.replace(
        /\.[A-Za-z]{2,3}(-[A-Za-z0-9]+)*(\.[^.]+)$/,
        "$2"
      );
      if (base !== file && claimed.has(base)) continue;
      diagnostics.push({
        level: "warning",
        code: "data-file-unused",
        file,
        message: "this file is not imported: no active source or framework asset declaration claims this path",
        hint: `Declared paths: ${[...claimed].sort().join(", ")}. Add a source for this file to the descriptor (\`worldData\` in world.yaml), or use a conventional source path.`
      });
    }
  }
  for (const directory of ["data", "characters", "media"])
    await visit(directory);
  return diagnostics;
}
function defaultSessionPlugins(manifest, catalogue) {
  const entries = [...catalogue.getAll().values()];
  const plan = worldPluginPlan(
    manifest.id,
    { pluginPolicy: manifest.pluginPolicy },
    entries.map((entry) => buildPluginSummary(entry))
  );
  return resolveSessionPluginPlan(plan.defaultPluginIds, catalogue, {
    excluded: plan.packs.find((pack) => pack.id === plan.selectedPackId)?.excluded,
    authorized: entries.map((entry) => entry.id),
    requiredContracts: manifest.pluginPolicy?.requires ?? []
  }).active;
}
async function collisionDiagnostics(worldDir, worldData, catalogue, defaultPlugins) {
  const collisions = conventionCollisions(catalogue);
  return (await conventionCollisionDiagnostics(
    worldDir,
    collisions,
    await descriptorSourcePaths(worldDir, worldData)
  )).map((diagnostic) => {
    const collision = collisions.find((item) => item.path === diagnostic.path);
    const started = collision?.claimants.filter(
      (item) => defaultPlugins.includes(item.pluginId)
    ).length ?? 0;
    return {
      level: started > 1 ? "error" : "warning",
      code: "convention-collision",
      file: diagnostic.path,
      message: diagnostic.message,
      hint: diagnostic.hint
    };
  });
}
function receiversOf(catalogue, contract) {
  return [...catalogue.getAll()].filter(
    ([, entry]) => entry.status !== "error" && Object.values(
      entry.packageManifest?.plugin?.contributes?.data ?? {}
    ).some((declaration) => declaration.accepts?.includes(contract))
  ).map(([id]) => id).sort(compareText);
}
async function checkWorldData(worldDir, manifest, catalogue, strict, defaultPlugins) {
  const diagnostics = [];
  const descriptor = await loadWorldDataDescriptor({
    worldRoot: worldDir,
    worldId: manifest.id,
    worldDataPath: manifest.worldData
  });
  let declaredDimensions;
  try {
    const dimensions = await readEffectiveDimensions({
      worldRoot: worldDir,
      manifest,
      sources: descriptor.sources
    });
    declaredDimensions = dimensions;
    const size = Object.values(dimensions).reduce(
      (total, dimension) => total + estimateTokens(JSON.stringify(dimension.initialValue)),
      0
    );
    if (size > DIMENSION_TOKEN_WARNING)
      diagnostics.push({
        level: "warning",
        code: "prompt-size",
        file: "world.yaml",
        pointer: "dimensions",
        message: `Initial dimension values occupy about ${size} tokens in the prompt projection.`,
        hint: "Keep live state compact; move descriptive archives to selective lorebook entries or plugin data."
      });
  } catch (error) {
    diagnostics.push({
      level: "error",
      code: "world-data",
      file: "world.yaml",
      pointer: "dimensions",
      message: error instanceof Error ? error.message : String(error),
      hint: "Check each dimension definition in `data/dimensions.yaml` or under `dimensions` in world.yaml."
    });
  }
  const collisions = await collisionDiagnostics(
    worldDir,
    manifest.worldData,
    catalogue,
    defaultPlugins
  );
  diagnostics.push(...collisions);
  if (!descriptor.diagnostics.some((item) => item.level === "error"))
    diagnostics.push(
      ...(await unclaimedDataFiles(worldDir, manifest, descriptor.sources)).filter(
        // A collision already says why the file is not read.
        (item) => !collisions.some((collision) => collision.file === item.file)
      )
    );
  if (!manifest.worldData) {
    if (!await worldHasData(worldDir, void 0)) return diagnostics;
  }
  const descriptorFile = manifest.worldData ?? "world.yaml";
  const summary = await loadWorldDataSummary({
    worldRoot: worldDir,
    worldId: manifest.id,
    worldDataPath: manifest.worldData,
    covelHome: NO_OVERRIDES_HOME
  });
  const fileOf = new Map(
    descriptor.sources.map((source) => [source.id, source.descriptor.path])
  );
  const loadErrors = summary.diagnostics.filter(
    (diagnostic) => diagnostic.level === "error"
  );
  for (const diagnostic of loadErrors)
    diagnostics.push({
      level: "error",
      code: "world-data",
      file: diagnostic.path ?? (diagnostic.sourceId ? fileOf.get(diagnostic.sourceId) ?? descriptorFile : descriptorFile),
      sourceId: diagnostic.sourceId,
      pointer: diagnostic.pointer,
      hint: diagnostic.hint,
      message: diagnostic.message
    });
  if (loadErrors.length > 0) return diagnostics;
  const known = knownDataContracts(catalogue);
  const unresolvedSources = /* @__PURE__ */ new Set();
  for (const source of descriptor.sources) {
    for (const contract of sourceContracts(source)) {
      if (known.has(contract)) continue;
      unresolvedSources.add(source.id);
      const suggestion = closestName(contract, known);
      diagnostics.push({
        level: suggestion || strict ? "error" : "warning",
        code: "unresolved-contract",
        file: descriptorFile,
        sourceId: source.id,
        message: `no scanned plugin accepts data contract "${contract}"; this source cannot be validated or imported`,
        hint: suggestion ? `Did you mean "${suggestion}"?` : "Pass the receiving plugin's directory with `--plugins`."
      });
    }
  }
  for (const source of descriptor.sources) {
    for (const uri of [source.descriptor.to, source.descriptor.indexTo]) {
      const target = uri ? parseWorldDataTarget(uri) : null;
      if (target?.kind !== "contract-data") continue;
      const receivers = receiversOf(catalogue, target.contract);
      if (receivers.length === 0 || receivers.some((id) => defaultPlugins.includes(id)))
        continue;
      diagnostics.push({
        level: "warning",
        code: "unrequested-receiver",
        file: fileOf.get(source.id) ?? descriptorFile,
        sourceId: source.id,
        message: `a new session of this world starts without a plugin that accepts data contract "${target.contract}" (${listSome(receivers)}); the source is imported only after the player turns one on`,
        hint: "Add the plugin to `pluginPolicy.plus`, or choose a `pluginPolicy.preset` whose pack has it."
      });
    }
  }
  const { routes } = characterBlockRoutes(catalogue);
  for (const source of descriptor.sources) {
    if (parseWorldDataTarget(source.descriptor.to)?.kind !== "characters")
      continue;
    let records;
    try {
      records = sourceItems((await readWorldDataSource(source)).value);
    } catch {
      continue;
    }
    for (const route of routes) {
      if (!records.some(
        (record) => isRecord(record) && record[route.field] !== void 0
      ))
        continue;
      const receivers = receiversOf(catalogue, route.contract);
      if (receivers.some((id) => defaultPlugins.includes(id))) continue;
      diagnostics.push({
        level: "warning",
        code: "unrequested-receiver",
        file: fileOf.get(source.id) ?? source.descriptor.path,
        sourceId: source.id,
        message: `a new session of this world starts without a plugin that accepts data contract "${route.contract}" (${listSome(receivers)}); the "${route.field}" field of its characters is imported only after the player turns one on`,
        hint: "Add the plugin to `pluginPolicy.plus`, or choose a `pluginPolicy.preset` whose pack has it."
      });
    }
  }
  const locales = declaredLocales(manifest);
  const seen = /* @__PURE__ */ new Map();
  for (const locale of locales) {
    const dimensions = await readEffectiveDimensions({
      worldRoot: worldDir,
      manifest,
      sources: descriptor.sources,
      locale
    }).catch(() => void 0);
    const preflight = await preflightWorldDataForSession({
      world: {
        metadata: { dimensions, characterSchema: manifest.characterSchema }
      },
      sessionId: "validate-world",
      worldId: manifest.id,
      worldsDirs: [path.dirname(worldDir)],
      now: (/* @__PURE__ */ new Date(0)).toISOString(),
      preflight: { registry: catalogue, executeProjectionHandlers: false },
      locale
    }).catch((error) => ({
      diagnostics: [
        {
          level: "error",
          message: error instanceof Error ? error.message : String(error),
          sourceId: void 0
        }
      ]
    }));
    for (const diagnostic of preflight.diagnostics) {
      if (diagnostic.level === "info") continue;
      if ("code" in diagnostic && diagnostic.code === "convention-collision")
        continue;
      if ("localeOverlay" in diagnostic && diagnostic.localeOverlay) continue;
      if (diagnostic.sourceId && unresolvedSources.has(diagnostic.sourceId))
        continue;
      const identity = `${diagnostic.level}\0${diagnostic.sourceId ?? ""}\0${"path" in diagnostic ? diagnostic.path : ""}\0${"pointer" in diagnostic ? diagnostic.pointer : ""}\0${diagnostic.message}`;
      const existing = seen.get(identity);
      if (existing) {
        existing.locales.push(locale);
        continue;
      }
      seen.set(identity, {
        level: diagnostic.level,
        code: "code" in diagnostic && diagnostic.code === "dimension-reference" ? "dimension-reference" : "world-data",
        file: ("path" in diagnostic ? diagnostic.path : void 0) ?? (diagnostic.sourceId ? fileOf.get(diagnostic.sourceId) ?? descriptorFile : descriptorFile),
        sourceId: diagnostic.sourceId,
        ..."pointer" in diagnostic && { pointer: diagnostic.pointer },
        ..."hint" in diagnostic && { hint: diagnostic.hint },
        locales: [locale],
        message: diagnostic.message
      });
    }
  }
  for (const diagnostic of seen.values())
    diagnostics.push(
      // Naming the locales only helps when the finding is locale-specific.
      diagnostic.locales.length === locales.length ? { ...diagnostic, locales: void 0 } : diagnostic
    );
  diagnostics.push(
    ...await checkLocaleFiles(worldDir, manifest, descriptor.sources)
  );
  diagnostics.push(
    ...(await checkWorldRecords({
      worldDir,
      sources: descriptor.sources,
      catalogue,
      attributes: manifest.characterSchema?.attributes,
      // A world that declares no dimensions may have them generated when a
      // session starts, so nothing is known to check against.
      dimensions: declaredDimensions && Object.keys(declaredDimensions).length > 0 ? declaredDimensions : void 0
    })).filter(
      (finding) => !diagnostics.some(
        (existing) => existing.code === finding.code && existing.file === finding.file && existing.pointer === finding.pointer && existing.message === finding.message
      )
    )
  );
  return diagnostics;
}
async function validateWorldPackage(options) {
  const worldDir = await realpath(options.worldDir).catch(
    () => path.resolve(options.worldDir)
  );
  let raw;
  let source;
  try {
    source = await readWorldManifestSource(worldDir);
    raw = source.raw;
  } catch (error) {
    return {
      diagnostics: [
        {
          level: "error",
          code: "manifest-invalid",
          file: "world.yaml",
          message: error instanceof Error ? error.message : String(error)
        }
      ]
    };
  }
  const validation = validateWorldManifest(raw, {
    ignoreUnknownRootFields: true
  });
  if (!validation.valid)
    return {
      diagnostics: (validation.errors ?? []).map((issue) => ({
        level: "error",
        code: "manifest-invalid",
        file: "world.yaml",
        pointer: issue.path || void 0,
        message: issue.message
      }))
    };
  const manifest = {
    ...validation.data,
    editions: source.editions
  };
  const catalogue = await loadPluginCatalogue(options.pluginsDirs);
  setWorldDataConventions(conventionsOfPlugins(catalogue));
  const defaultPlugins = defaultSessionPlugins(manifest, catalogue);
  const strict = options.strict === true;
  return {
    worldId: manifest.id,
    diagnostics: [
      ...(validation.ignoredFields ?? []).map((field) => ({
        level: "warning",
        code: "manifest-unknown-field",
        file: "world.yaml",
        pointer: field,
        message: `unknown field "${field}" is ignored`,
        hint: "Remove the field or correct its name."
      })),
      ...(validation.droppedSections ?? []).map((issue) => ({
        level: "error",
        code: "manifest-invalid",
        file: "world.yaml",
        pointer: issue.path,
        message: `${issue.message}; the world loads without its pluginPolicy`,
        hint: "Write `pluginPolicy` as `preset`, `plus`, `pitch`, `packs` and `requires`."
      })),
      ...checkDefaultValues(source.base),
      ...inlineLocaleMapDiagnostics(
        "world.yaml",
        source.base,
        manifest.defaultLocale
      ),
      ...overlayDiagnostics(source.issues),
      ...await checkLore(worldDir, manifest),
      ...await checkThemeMusic(worldDir, manifest),
      ...await checkCover(worldDir, manifest),
      ...await checkLocaleFileNames(worldDir, manifest),
      ...await checkEditions(worldDir, manifest),
      ...checkPluginReferences(manifest, catalogue, strict),
      ...await checkWorldData(
        worldDir,
        manifest,
        catalogue,
        strict,
        defaultPlugins
      )
    ]
  };
}
export {
  loadPluginCatalogue,
  validateWorldPackage
};
