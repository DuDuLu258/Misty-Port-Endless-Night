import { withPendingProposals } from "@covel/plugin-handlers-utils";

import { createHash } from "node:crypto";
import {
  REGISTRY_KEY,
  SCENES_NS,
  STAGE_KEY,
  STAGE_NS,
  buildStageRecord,
  makeStageProposal,
} from "../../lib/stage-data.js";
import { matchScene } from "../../lib/scene-match.js";
import { evaluateSceneGate } from "../../lib/scene-gate.js";

/**
 * Resolve the current scene + time of day from a `scene.set` event and
 * publish `stage/current` for the visual stage. A location that matches the
 * world scene registry uses its art; any other location has no backdrop and
 * the stage falls back to the world image.
 *
 * @type {import("@covel/plugin-handlers-utils").PluginFunctionHandler}
 */
export default async function handler(ctx) {
  const evt = ctx.triggerEvent;
  const location =
    typeof evt?.data?.location === "string" ? evt.data.location.trim() : "";
  if (!evt || evt.topic !== "scene.set" || !location) {
    return {
      outcome: "success",
      value: { skipped: true, reason: "no usable scene.set payload" },
    };
  }
  const variant = evt.data.timeOfDay === "night" ? "night" : "day";

  const [registry, previous] = ctx.pluginData
    ? await Promise.all([
        ctx.pluginData.get(SCENES_NS, REGISTRY_KEY),
        ctx.pluginData.get(STAGE_NS, STAGE_KEY),
      ])
    : [null, null];

  // P0 scene gate: the narrative may only move the player to a scene this turn
  // authorized. `caseTurn.sceneGate` is produced by the pre-turn investigation
  // intent runtime; it is absent for other worlds and when upstream skips, and
  // then the resolver behaves exactly as before.
  const gate = evaluateSceneGate(
    ctx.inputs?.caseTurn?.value?.sceneGate,
    location,
  );
  if (!gate.allowed) {
    return {
      outcome: "success",
      value: {
        skipped: true,
        rejected: "scene-gate",
        reason: gate.reason ?? "locked",
        requested: location,
        sceneId: gate.sceneId,
        stage: previous ?? null,
      },
    };
  }

  const scenes = Array.isArray(registry?.scenes) ? registry.scenes : [];
  const worldMatch = matchScene(scenes, location);
  const candidate = worldMatch
    ? {
        sceneId: String(worldMatch.sceneId),
        name: typeof worldMatch.name === "string" ? worldMatch.name : location,
        source: "world",
        day: worldMatch.day ?? null,
        night: worldMatch.night ?? null,
      }
    : {
        sceneId: sceneIdForLocation(location),
        name: location,
        source: "none",
        day: null,
        night: null,
      };

  const sameScene = previous?.sceneId === candidate.sceneId;
  const stage = buildStageRecord(ctx, {
    sceneId: candidate.sceneId,
    name: candidate.name,
    variant,
    source: candidate.source,
    day: candidate.day,
    night: candidate.night,
    turnId: ctx.turnId,
    // S3：把该场景的常驻 NPC 一并落库，供 cast 判断"谁应该在这里"。
    npcs: gate.npcs,
    // 地点表的稳定 id；提示过滤（按场景筛 hint）依赖它。
    placeId: gate.sceneId ?? undefined,
    enteredTurn: sameScene
      ? previous.enteredTurn
      : Math.max(
          0,
          (ctx.logicalTurn ?? 1) - (ctx.execution?.origin === "player" ? 0 : 1),
        ),
  });

  // A repeated scene.set for the same scene, variant and source is a no-op.
  // The roster must match too: an older save has no `npcs`, and the first
  // scene.set after this change has to upgrade the record instead of no-oping.
  const isNoOp =
    previous &&
    typeof previous === "object" &&
    previous.sceneId === stage.sceneId &&
    previous.variant === stage.variant &&
    previous.source === stage.source &&
    JSON.stringify(previous.npcs ?? []) === JSON.stringify(stage.npcs ?? []) &&
    (previous.placeId ?? "") === (stage.placeId ?? "");
  if (isNoOp) {
    return {
      outcome: "success",
      value: { skipped: true, reason: "no-op: scene/variant unchanged", stage },
    };
  }

  return withPendingProposals({ outcome: "success", value: { stage } }, [
    makeStageProposal(ctx, stage),
  ]);
}

/**
 * Deterministic scene id for a location that has no registry entry —
 * `loc-` + first 8 hex chars of sha256(location) — so repeated scene.set
 * events for the same unmatched location are recognised as no-ops.
 *
 * @param {string} location
 * @returns {string}
 */
function sceneIdForLocation(location) {
  return `loc-${createHash("sha256").update(location, "utf8").digest("hex").slice(0, 8)}`;
}
