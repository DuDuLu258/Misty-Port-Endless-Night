import { compareText } from "@covel/shared";
import {
  COVEL_EVENT_META,
  PROPOSAL_TYPES,
  inputInjectDeclSchema,
  outputKindSchema,
  triggerTypeSchema,
  worldDataEffectSchema,
  worldDataMergeModeSchema,
  worldDataSourceKindSchema,
  isHiddenPluginDataNamespace
} from "@covel/shared";
import { resolveEffectsPolicy } from "@covel/runtime";
import { buildPluginDetail } from "../../lib/plugin-descriptor.js";
import { runnablePluginIds } from "./session/plugins.js";
const WORLD_DATA_TARGET_URIS = [
  "world:metadata.<path>",
  "contract:<contractId>",
  "contract:<contractId>+lorebook",
  "lorebook",
  "characters",
  "media"
];
const WORLD_DATA_SCHEMA_URIS = [
  "covel://world/dimensions",
  "contract:<contractId>",
  "<local-json-schema-path>"
];
function uniqueSorted(values) {
  return [...new Set(values)].sort((a, b) => compareText(a, b));
}
function enumValues(schema) {
  return [...schema.options];
}
function buildFrameworkCapabilities(builtinToolNames) {
  return {
    schemaVersion: 1,
    framework: {
      pluginManifest: {
        triggerTypes: enumValues(triggerTypeSchema),
        outputKinds: enumValues(outputKindSchema),
        runtimeTypes: ["agent", "function"],
        executionModes: ["sync", "background"],
        turnCompletionModes: ["await", "detached"],
        // Derived from the inject discriminated union so a new kind
        // (e.g. runtime-export) can never go missing from the advert.
        inputInjectKinds: inputInjectDeclSchema.options.map(
          (option) => option.shape.kind.value
        ),
        uiSlots: ["right", "message"]
      },
      scheduling: {
        effectsPolicy: resolveEffectsPolicy()
      },
      pluginData: {
        scope: "(sessionId, pluginId, namespace, key)",
        reservedNamespaces: ["_runtime_jobs", "_logs"],
        writePaths: [
          "builtin-tool:plugin-data-set",
          "builtin-tool:plugin-data-set-batch",
          "function-output:pluginData[]",
          "local-tool:withPendingProposals(plugin.data)",
          "local-tool:withPendingProposals(plugin.data.batch)",
          "plugin-rpc:context.store.setPluginData",
          "management-api:PUT /api/sessions/:id/plugin-data/:pluginId/:namespace/:key"
        ],
        readPaths: [
          "builtin-tool:plugin-data-get",
          "builtin-tool:plugin-data-list",
          "input.inject:plugin-data",
          "function-ctx.store.getPluginData",
          "function-ctx.store.listPluginData",
          "management-api:GET /api/sessions/:id/plugin-data/:pluginId/:namespace"
        ]
      },
      tools: {
        builtin: uniqueSorted(builtinToolNames)
      },
      proposals: {
        types: PROPOSAL_TYPES,
        pluginDataTypes: ["plugin.data", "plugin.data.batch"]
      },
      protocol: {
        events: uniqueSorted(Object.keys(COVEL_EVENT_META))
      },
      worldData: {
        sourceKinds: enumValues(worldDataSourceKindSchema),
        mergeModes: enumValues(worldDataMergeModeSchema),
        effects: enumValues(worldDataEffectSchema),
        targetUris: WORLD_DATA_TARGET_URIS,
        schemaUris: WORLD_DATA_SCHEMA_URIS,
        schemas: {}
      }
    }
  };
}
function valueType(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}
function buildPluginDataIndex(records) {
  const byNamespace = /* @__PURE__ */ new Map();
  for (const record of records) {
    const bucket = byNamespace.get(record.namespace) ?? {
      count: 0,
      latestUpdatedAt: void 0,
      keys: []
    };
    bucket.count += 1;
    bucket.keys.push({
      key: record.key,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      valueType: valueType(record.value)
    });
    if (!bucket.latestUpdatedAt || record.updatedAt > bucket.latestUpdatedAt) {
      bucket.latestUpdatedAt = record.updatedAt;
    }
    byNamespace.set(record.namespace, bucket);
  }
  return [...byNamespace.entries()].map(([namespace, bucket]) => ({
    namespace,
    count: bucket.count,
    latestUpdatedAt: bucket.latestUpdatedAt,
    keys: bucket.keys.sort((a, b) => compareText(a.key, b.key))
  })).sort((a, b) => compareText(a.namespace, b.namespace));
}
async function buildSessionDiscoverySnapshot(options) {
  const session = await options.store.getSession(options.sessionId);
  const activePluginIds = session && options.registry ? runnablePluginIds(session.activePlugins, options.registry) : session?.activePlugins ?? [];
  const pluginEntries = options.registry ? activePluginIds.map((pluginId) => options.registry?.get(pluginId)).filter((entry) => Boolean(entry)) : [];
  return {
    framework: buildFrameworkCapabilities(options.builtinToolNames).framework,
    plugins: pluginEntries.map(
      (entry) => buildPluginDetail(entry, options.isEntryPublished)
    ),
    pluginData: await Promise.all(
      activePluginIds.map(async (pluginId) => ({
        pluginId,
        namespaces: buildPluginDataIndex(
          (await options.store.listPluginData(options.sessionId, pluginId)).filter((record) => !isHiddenPluginDataNamespace(record.namespace))
        )
      }))
    )
  };
}
export {
  buildFrameworkCapabilities,
  buildPluginDataIndex,
  buildSessionDiscoverySnapshot
};
