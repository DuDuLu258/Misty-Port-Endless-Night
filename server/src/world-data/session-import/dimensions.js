import { readWorldDataSource } from "../source-reader.js";
import {
  parseWorldDataTarget,
  DIMENSION_CONTRACT,
  DIMENSION_DATA_NAMESPACE,
  resolveWorldDimensionsLocale,
  worldDimensionsSchema
} from "@covel/shared";
import { canonicalJson, sha256Hex } from "../digest.js";
import { DimensionProviderConflictError } from "../dimension-provider-conflict.js";
function parseDimensions(value) {
  const parsed = worldDimensionsSchema.safeParse(
    value === void 0 ? {} : value
  );
  if (!parsed.success)
    throw new Error(`invalid world dimensions: ${parsed.error.message}`);
  return parsed.data;
}
function dimensionProvidersOf(registry, activePlugins) {
  return [...registry?.getAll() ?? []].filter(
    ([id, entry]) => entry.status !== "error" && (!activePlugins || activePlugins.includes(id)) && entry.packageManifest?.plugin?.provides?.some(
      (provided) => (typeof provided === "string" ? provided : provided.contract) === DIMENSION_CONTRACT
    )
  ).map(([id]) => id);
}
function activeDimensionProvider(deps) {
  const providers = dimensionProvidersOf(deps?.registry, deps?.activePlugins);
  if (providers.length > 1) throw new DimensionProviderConflictError(providers);
  return providers[0];
}
function appendDimensionPlan(plan, dimensions, deps, locale) {
  const definitions = resolveWorldDimensionsLocale(
    parseDimensions(dimensions),
    locale
  );
  const provider = activeDimensionProvider(deps);
  if (!provider) {
    const ids = Object.keys(definitions);
    if (ids.length === 0) return plan;
    return {
      ...plan,
      skippedDimensions: ids,
      diagnostics: [
        ...plan.diagnostics,
        {
          level: "warning",
          code: "dimension-provider-missing",
          message: `No active plugin provides ${DIMENSION_CONTRACT}, so the world's dimensions (${ids.join(", ")}) are left out of the session`,
          hint: `Turn on a plugin that provides ${DIMENSION_CONTRACT} to use them.`
        }
      ]
    };
  }
  const source = {
    id: "dimensions",
    origin: "world",
    overridden: false,
    order: 0,
    resolvedOrder: 0,
    pathOrigin: { descriptorRoot: ".", origin: "world" },
    descriptor: {
      kind: "json",
      path: "world.yaml",
      to: "world:metadata.dimensions",
      merge: "replace"
    }
  };
  return {
    ...plan,
    writes: [
      ...plan.writes,
      ...Object.entries(definitions).map(([key, definition]) => ({
        kind: "plugin-data",
        target: `contract:${DIMENSION_CONTRACT}`,
        source,
        sourceDigest: sha256Hex(canonicalJson(definition)),
        pluginId: provider,
        namespace: DIMENSION_DATA_NAMESPACE,
        key,
        value: { definition, value: definition.initialValue, version: 1 }
      }))
    ]
  };
}
async function readEffectiveDimensions(args) {
  const declared = [
    .../* @__PURE__ */ new Set([
      ...args.manifest.defaultLocale ? [args.manifest.defaultLocale] : [],
      ...args.manifest.editions ?? []
    ])
  ];
  let definitions = parseDimensions(args.manifest.dimensions);
  for (const source of args.sources ?? []) {
    const target = parseWorldDataTarget(source.descriptor.to);
    if (target?.kind !== "world-metadata" || target.path.join(".") !== "dimensions")
      continue;
    const read = await readWorldDataSource(source, void 0, {
      overlays: {
        mode: "compile",
        baseLocale: args.manifest.defaultLocale,
        declared
      }
    });
    if (read.diagnostics.some((diagnostic) => diagnostic.level === "error"))
      throw new Error(
        read.diagnostics.map((diagnostic) => diagnostic.message).join("; ")
      );
    definitions = parseDimensions(read.value);
  }
  return resolveWorldDimensionsLocale(
    definitions,
    args.locale ?? args.manifest.defaultLocale
  );
}
export {
  activeDimensionProvider,
  appendDimensionPlan,
  dimensionProvidersOf,
  readEffectiveDimensions
};
