import { Hono } from "hono";
import { errorBody } from "../../../api-error.js";
import { BUILTIN_PLUGIN_PACKS } from "../../../config/plugin-packs.js";
import { buildPluginSummary } from "../../../lib/plugin-descriptor.js";
import { isRecord } from "../../../lib/is-record.js";
const worldPluginPlanRoutes = new Hono();
function stringArray(value) {
  return Array.isArray(value) ? value.filter(
    (item) => typeof item === "string" && item.length > 0
  ) : [];
}
function i18nText(value) {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return void 0;
  const entries = Object.entries(value).filter(
    (entry) => typeof entry[1] === "string"
  );
  return entries.length > 0 ? Object.fromEntries(entries) : void 0;
}
function pitched(pack, pitch) {
  if (!isRecord(pitch)) return pack;
  const label = i18nText(pitch.label);
  const description = i18nText(pitch.description);
  const reason = i18nText(pitch.reason);
  return {
    ...pack,
    ...label ? { label } : {},
    ...description ? { description } : {},
    ...reason ? { reason } : {},
    source: "world"
  };
}
function resolvePolicy(metadata) {
  const raw = isRecord(metadata?.pluginPolicy) ? metadata.pluginPolicy : {};
  const preset = typeof raw.preset === "string" && BUILTIN_PLUGIN_PACKS.some((pack) => pack.id === raw.preset) ? raw.preset : void 0;
  const named = stringArray(raw.packs);
  const offered = named.length > 0 ? named.flatMap((id) => {
    const pack = BUILTIN_PLUGIN_PACKS.find((item) => item.id === id);
    return pack ? [pack] : [];
  }) : [...BUILTIN_PLUGIN_PACKS];
  const presetPack = BUILTIN_PLUGIN_PACKS.find((pack) => pack.id === preset);
  return {
    policy: {
      ...preset ? { preset } : {},
      plus: stringArray(raw.plus),
      requires: stringArray(raw.requires)
    },
    packs: presetPack ? [
      pitched(presetPack, raw.pitch),
      ...offered.filter((pack) => pack.id !== presetPack.id)
    ] : offered
  };
}
function dropMissingRequests(resolved, installed) {
  const missing = [];
  const keepInstalled = (ids, packId) => ids.filter((pluginId) => {
    if (installed.has(pluginId)) return true;
    missing.push({ pluginId, ...packId ? { packId } : {} });
    return false;
  });
  return {
    policy: {
      ...resolved.policy,
      plus: keepInstalled(resolved.policy.plus)
    },
    packs: resolved.packs.map((pack) => ({
      ...pack,
      requested: keepInstalled(pack.requested, pack.id),
      // Turning off a plugin this host lacks changes nothing.
      ...pack.excluded ? {
        excluded: pack.excluded.filter(
          (pluginId) => installed.has(pluginId)
        )
      } : {}
    })),
    missing
  };
}
function worldPluginPlan(worldId, metadata, plugins) {
  const { policy, packs, missing } = dropMissingRequests(
    resolvePolicy(metadata),
    new Set(plugins.map((plugin) => plugin.id))
  );
  const selectedPack = policy.preset ? packs.find((pack) => pack.id === policy.preset) : void 0;
  return {
    worldId,
    packs,
    policy,
    ...selectedPack ? { selectedPackId: selectedPack.id } : {},
    defaultPluginIds: [
      .../* @__PURE__ */ new Set([...selectedPack?.requested ?? [], ...policy.plus])
    ],
    missing
  };
}
worldPluginPlanRoutes.get("/:id/plugin-plan", async (c) => {
  const worldId = c.req.param("id");
  const world = await c.get("store").getWorld(worldId);
  if (!world) {
    return c.json(
      errorBody("World not found", { code: "world_not_found" }),
      404
    );
  }
  const plugins = [...c.get("pluginRegistry").getAll().values()].map(
    (entry) => buildPluginSummary(entry, c.get("isPluginEntryPublished"))
  );
  return c.json(worldPluginPlan(worldId, world.metadata, plugins));
});
export {
  worldPluginPlan,
  worldPluginPlanRoutes
};
