import { readFile } from "node:fs/promises";
import { KERNEL_WORLD_DATA_PATHS, parseWorldDataTarget } from "@covel/shared";
import { describeAuthoringSurface } from "../authoring/describe.js";
import { conventionsOfPlugins } from "./conventions.js";
import { resolveWorldDataSchema } from "./schema-registry.js";
function source(contract, index, value, lorebook = false) {
  return {
    id: `contract${index}`,
    descriptor: {
      kind: "json",
      path: `data/contract-${index}.json`,
      schema: `contract:${contract}`,
      to: `contract:${contract}${lorebook ? "+lorebook" : ""}`,
      key: "id"
    },
    order: index,
    resolvedOrder: index,
    origin: "world",
    overridden: false,
    pathOrigin: { descriptorRoot: ".", origin: "world" },
    ...value === void 0 ? {} : { inlineValue: value }
  };
}
function portableCharacterSources(value) {
  if (value === void 0) return [];
  if (!Array.isArray(value))
    throw new Error("embeddedCharacters must be an array");
  return [
    {
      id: "characters",
      descriptor: {
        kind: "json",
        path: KERNEL_WORLD_DATA_PATHS.characters,
        to: "characters",
        key: "id"
      },
      order: 0,
      resolvedOrder: 0,
      origin: "world",
      overridden: false,
      pathOrigin: { descriptorRoot: ".", origin: "world" },
      inlineValue: value
    }
  ];
}
function portableContractSources(value) {
  if (value === void 0) return [];
  if (!Array.isArray(value))
    throw new Error("world contractData must be an array");
  const identities = /* @__PURE__ */ new Set();
  return value.map((record, index) => {
    if (!record || typeof record !== "object" || typeof record.contract !== "string" || parseWorldDataTarget(`contract:${record.contract}`)?.kind !== "contract-data" || record.contract.includes("+") || typeof record.key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(record.key) || !record.value || typeof record.value !== "object" || Array.isArray(record.value) || record.value.id !== record.key || record.lorebook !== void 0 && record.lorebook !== true) {
      throw new Error(`Invalid world contractData record at index ${index}`);
    }
    const identity = `${record.contract}/${record.key}`;
    if (identities.has(identity))
      throw new Error(`Duplicate world contractData record: ${identity}`);
    identities.add(identity);
    return source(
      record.contract,
      index,
      record.value,
      record.lorebook === true
    );
  });
}
async function worldGenerationDataContracts(registry, onWarning) {
  if (!registry) return [];
  const surface = await describeAuthoringSurface(registry);
  for (const issue of surface.diagnostics ?? [])
    onWarning?.(`${issue.pluginId}/${issue.namespace}: ${issue.message}`);
  const conventions = conventionsOfPlugins(registry);
  const result = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of surface.contracts) {
    if (!item.generate || seen.has(item.contract) || registry.get(item.pluginId)?.status === "error")
      continue;
    seen.add(item.contract);
    const declared = item.source?.entry;
    const conventional = declared !== void 0 && conventions.some(
      ({ entry }) => entry.path === declared.path && entry.to === declared.to
    );
    try {
      const schema = await resolveWorldDataSchema({
        source: source(item.contract, result.length),
        deps: { registry }
      });
      if (!schema || "level" in schema || schema.kind !== "local")
        throw new Error(
          `Cannot load world generation schema for ${item.contract}`
        );
      result.push({
        contract: item.contract,
        schema: JSON.parse(await readFile(schema.path, "utf8")),
        validate: (value) => Boolean(schema.validate(value)),
        title: item.title,
        ...item.hint ? { hint: item.hint } : {},
        ...item.example !== void 0 ? { example: item.example } : {},
        // A session has every `kind: core` plugin already.
        ...registry.get(item.pluginId)?.packageManifest?.plugin?.kind === "core" ? {} : { pluginId: item.pluginId },
        lorebook: declared?.to.endsWith("+lorebook") === true,
        ...item.characterField ? { characterField: item.characterField } : {},
        ...declared && conventional && (declared.kind === "yaml" || declared.kind === "json") ? {
          source: {
            kind: declared.kind,
            path: declared.path,
            ...declared.localeArrayKeys ? { localeArrayKeys: declared.localeArrayKeys } : {}
          }
        } : {}
      });
    } catch (error) {
      const message = `${item.pluginId}/${item.namespace} (${item.contract}): ${error instanceof Error ? error.message : String(error)}`;
      console.warn(`[authoring] Skipping ${message}`);
      onWarning?.(message);
    }
  }
  return result;
}
export {
  portableCharacterSources,
  portableContractSources,
  worldGenerationDataContracts
};
