import {
  pluginRuntimeManifests
} from "@covel/plugin-loader";
import { compareText } from "@covel/shared";
import {
  effectiveTurnCompletion,
  getRuntimeSpec,
  stageRank,
  STAGE_ORDER
} from "@covel/shared";
import path from "node:path";
import { buildPluginLoadDiagnostics } from "../../lib/plugin-load-diagnostics.js";
import {
  docPathFromAbsolute,
  isStoryRuntime,
  textValue
} from "./shared.js";
const STAGE_SEGMENT_META = {
  setup: { labelText: { "zh-CN": "\u5F00\u573A\u51C6\u5907", "en-US": "Setup" } },
  "pre-turn": { labelText: { "zh-CN": "\u53D9\u4E8B\u524D", "en-US": "Pre-Turn" } },
  narrative: { labelText: { "zh-CN": "\u53D9\u4E8B", "en-US": "Narrative" } },
  "post-turn": { labelText: { "zh-CN": "\u53D9\u4E8B\u540E", "en-US": "Post-Turn" } },
  audit: { labelText: { "zh-CN": "\u5BA1\u8BA1", "en-US": "Audit" } }
};
const FLOW_SEGMENTS = [
  ...STAGE_ORDER.map((stage) => ({
    id: stage,
    ...STAGE_SEGMENT_META[stage]
  })),
  {
    id: "event-manual",
    labelText: { "zh-CN": "\u4E8B\u4EF6 / \u624B\u52A8", "en-US": "Event & Manual" }
  }
];
function buildPluginFlowResponse(registry) {
  const plugins = [];
  const steps = [];
  for (const entry of registry.getAll().values()) {
    if (entry.status === "error") continue;
    const summary = entry.summary;
    const manifests = pluginRuntimeManifests(entry);
    const pluginName = summary.displayName ?? summary.name ?? entry.id;
    const pluginDescription = summary.description;
    plugins.push({
      id: entry.id,
      name: pluginName,
      description: pluginDescription,
      kind: summary.kind,
      runtimeIds: manifests.map((item) => item.manifest.name),
      ...buildPluginLoadDiagnostics(entry)
    });
    for (const parsed of manifests) {
      const manifest = parsed.manifest;
      const runtimeId = manifest.name;
      const runtimeName = runtimeId.includes("/") ? runtimeId.split("/").at(-1) ?? runtimeId : runtimeId;
      const stage = getRuntimeSpec(manifest).stage;
      const segmentId = stage ?? "event-manual";
      const mdPath = entry.runtimeManifestPaths?.[runtimeId];
      const docPath = mdPath && entry.rootPath ? docPathFromAbsolute(path.resolve(entry.rootPath, ".."), mdPath) : "";
      steps.push({
        id: runtimeId,
        pluginId: entry.id,
        pluginName,
        runtimeId,
        runtimeName,
        description: textValue(manifest.description),
        kind: summary.kind,
        ...stage !== void 0 ? { stage } : {},
        segmentId,
        runtimeType: manifest.runtimeType ?? "agent",
        outputKind: manifest.outputKind ?? "system",
        outputContract: manifest.outputContract,
        execution: manifest.execution ?? "sync",
        model: manifest.model,
        trigger: {
          type: manifest.trigger?.type ?? "auto",
          every: manifest.trigger?.every,
          cooldownTurns: manifest.trigger?.cooldownTurns,
          maxTriggerCount: manifest.trigger?.maxTriggerCount,
          startTurn: manifest.trigger?.startTurn
        },
        injects: (manifest.input?.inject ?? []).map((inject) => ({
          kind: inject.kind,
          ...inject.kind === "plugin-data" ? {
            namespace: inject.namespace,
            format: inject.format,
            as: inject.as
          } : inject.kind === "kernel" ? { name: inject.name, from: inject.from } : { name: inject.name, recordAs: inject.recordAs }
        })),
        tools: {
          builtin: [...manifest.tools?.builtin ?? []],
          // Entry-registered tool NAMES — pass through unchanged (a dotted
          // name like `foo.v2` must not lose its suffix).
          local: [...manifest.tools?.plugin ?? []]
        },
        docPath,
        isStoryRuntime: isStoryRuntime(manifest),
        turnCompletion: effectiveTurnCompletion(manifest)
      });
    }
  }
  steps.sort(
    (a, b) => stageRank(a.stage) - stageRank(b.stage) || compareText(a.runtimeId, b.runtimeId)
  );
  plugins.sort((a, b) => compareText(a.id, b.id));
  return {
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    segments: FLOW_SEGMENTS.map((segment) => ({
      ...segment,
      label: textValue(segment.labelText)
    })),
    plugins,
    steps
  };
}
export {
  buildPluginFlowResponse
};
