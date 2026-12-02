import { STAGE_KEY, STAGE_NS } from "../../lib/stage-data.js";

/**
 * Publish the current scene as `scene-context@1` (pre-turn, no model call).
 *
 * Reads this plugin's own `stage/current` — the resolver is its only writer —
 * and exposes the parts other plugins need: the stable place id, the display
 * name the narrative wrote, and the resident-NPC roster.
 *
 * @type {import("@covel/plugin-handlers-utils").PluginFunctionHandler}
 */
export default async function handler(ctx) {
  if (!ctx.pluginData) {
    return { outcome: "success", value: { scene: null } };
  }
  const stage = await ctx.pluginData.get(STAGE_NS, STAGE_KEY);
  if (!stage || typeof stage !== "object") {
    return { outcome: "success", value: { scene: null } };
  }
  const id =
    typeof stage.placeId === "string" && stage.placeId
      ? stage.placeId
      : typeof stage.sceneId === "string" && stage.sceneId
        ? stage.sceneId
        : "";
  return {
    outcome: "success",
    value: {
      scene: {
        id,
        name: typeof stage.name === "string" ? stage.name : "",
        npcs: Array.isArray(stage.npcs)
          ? stage.npcs.filter((item) => typeof item === "string")
          : [],
      },
    },
  };
}
