import {
  getPluginTrustInfo
} from "@covel/plugin-loader";
import {
  disabledDependents,
  resolveConfirmedSessionPlugins,
  resolveSessionPlugins
} from "@covel/shared";
import {
  buildPluginSummary,
  pluginContractFacts
} from "../../../lib/plugin-descriptor.js";
import { hasServerCodeGrant } from "../approval-verdict.js";
function storedPluginSelection(selection) {
  return {
    requested: selection.requested,
    excluded: selection.excluded,
    ...selection.requiredContracts.length > 0 ? { requiredContracts: selection.requiredContracts } : {}
  };
}
function readSessionPluginSelection(session) {
  const raw = session.metadata?.pluginSelection;
  const selection = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const strings = (v) => Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
  return {
    requested: strings(selection.requested),
    excluded: strings(selection.excluded),
    requiredContracts: strings(selection.requiredContracts)
  };
}
function authorizedSessionPluginIds(registry, gate, session) {
  return [...registry.getAll().values()].filter(
    (entry) => getPluginTrustInfo(entry.id, entry.source).autoLoad || Boolean(session && gate && hasServerCodeGrant(gate, session, entry.id))
  ).map((entry) => entry.id);
}
function resolveSessionPluginPlan(requested, registry, options = {}) {
  const authorized = new Set(
    options.authorized ?? authorizedSessionPluginIds(registry)
  );
  return resolveSessionPlugins({
    requested,
    excluded: options.excluded,
    requiredContracts: options.requiredContracts,
    plugins: resolvablePlugins(registry.getAll().values()).map((facts) => ({
      ...facts,
      authorized: authorized.has(facts.id)
    }))
  });
}
function confirmedPluginIds(plan, requested, registry) {
  const dependents = disabledDependents(plan, {
    requested,
    plugins: resolvablePlugins(registry.getAll().values())
  }).map((item) => item.pluginId);
  return [.../* @__PURE__ */ new Set([...plan.active, ...dependents])];
}
function resolvablePlugins(entries) {
  return [...entries].filter((entry) => entry.status !== "error").map(pluginContractFacts);
}
function resolveSessionPluginSet(confirmed, entries, requiredContracts) {
  const set = resolveConfirmedSessionPlugins({
    confirmed,
    plugins: resolvablePlugins(entries.values()),
    ...requiredContracts ? { requiredContracts } : {}
  });
  return {
    ...set,
    rejected: set.rejected.map(
      (item) => item.code === "unknown-plugin" && entries.has(item.pluginId) ? { ...item, reason: `Plugin ${item.pluginId} failed to load` } : item
    )
  };
}
function runnablePluginIds(confirmed, registry) {
  return resolveSessionPluginSet(confirmed, registry.getAll()).active;
}
function sessionPluginIds(session, registry) {
  return runnablePluginIds(session.activePlugins ?? [], registry);
}
function worldRequiredContracts(world) {
  const policy = world?.metadata?.pluginPolicy;
  const requires = policy && typeof policy === "object" && !Array.isArray(policy) ? policy.requires : void 0;
  return Array.isArray(requires) ? requires.filter((item) => typeof item === "string") : [];
}
function unmetRequirementMessage(item) {
  const candidates = item.candidates?.join(", ");
  switch (item.code) {
    case "ambiguous-provider":
      return `This world requires ${item.contract}, which several installed plugins provide (${candidates}). Request one of them.`;
    case "approval-required":
      return `This world requires ${item.contract}; its provider (${candidates}) awaits approval.`;
    case "excluded":
      return `This world requires ${item.contract}, but every provider (${candidates}) is disabled.`;
    case "missing-provider":
      return candidates ? `This world requires ${item.contract}, but its provider (${candidates}) cannot be activated.` : `This world requires ${item.contract}, and no installed plugin provides it.`;
  }
}
function unknownPluginIds(requestedPlugins, registry) {
  return requestedPlugins.filter((id) => !registry.get(id));
}
function buildAvailablePluginList(active, registry, plan, options = {}) {
  const authorized = new Set(
    options.authorized ?? authorizedSessionPluginIds(registry)
  );
  return [...registry.getAll().values()].map((entry) => {
    const rejection = plan?.rejected.find((item) => item.pluginId === entry.id);
    const isActive = active.includes(entry.id);
    return {
      ...buildPluginSummary(entry, options.isEntryPublished),
      serverCodeApproved: authorized.has(entry.id),
      active: isActive,
      locked: false,
      sessionState: isActive ? "active" : rejection?.code === "approval-required" ? "approval-required" : rejection ? "rejected" : "inactive",
      ...plan?.autoAdded.includes(entry.id) ? { autoAdded: true } : {},
      ...rejection ? { rejection } : {},
      ...rejection?.code === "approval-required" ? { approvalRequired: true } : {}
    };
  });
}
function buildSessionPluginView(session, registry, options) {
  const selection = readSessionPluginSelection(session);
  const set = resolveSessionPluginSet(
    session.activePlugins ?? [],
    registry.getAll(),
    selection.requiredContracts
  );
  const authorized = new Set(options.authorized);
  const awaitingApproval = [
    .../* @__PURE__ */ new Set([...set.active, ...selection.requested])
  ].filter((id) => {
    const entry = registry.get(id);
    return entry !== void 0 && entry.status !== "error" && !selection.excluded.includes(id) && getPluginTrustInfo(id, entry.source).source === "community" && !authorized.has(id);
  });
  const resolution = {
    ...set,
    active: set.active.filter((id) => !awaitingApproval.includes(id)),
    rejected: [
      ...set.rejected,
      ...awaitingApproval.map((pluginId) => ({
        pluginId,
        code: "approval-required",
        reason: `Plugin ${pluginId} requires approval`
      }))
    ]
  };
  return {
    items: buildAvailablePluginList(
      resolution.active,
      registry,
      resolution,
      options
    ),
    resolution,
    unavailable: set.rejected
  };
}
function buildSnapshotPluginList(registry, activeIds) {
  return [...registry.getAll().values()].map((entry) => {
    const plugin = buildPluginSummary(entry);
    const stage = plugin.runtimes[0]?.stage;
    return {
      id: plugin.id,
      displayName: plugin.displayName,
      active: activeIds.has(plugin.id),
      ...stage !== void 0 ? { stage } : {}
    };
  });
}
export {
  authorizedSessionPluginIds,
  buildAvailablePluginList,
  buildSessionPluginView,
  buildSnapshotPluginList,
  confirmedPluginIds,
  readSessionPluginSelection,
  resolveSessionPluginPlan,
  resolveSessionPluginSet,
  runnablePluginIds,
  sessionPluginIds,
  storedPluginSelection,
  unknownPluginIds,
  unmetRequirementMessage,
  worldRequiredContracts
};
