import { makeProposal, withPendingProposals } from "@covel/plugin-handlers-utils";
import { settleCasePacing } from "../../lib/wugang-pacing.js";

export default async function handler(ctx) {
  if (ctx.world?.worldRecord?.id !== "wugang-changye" || ctx.execution?.origin !== "player")
    return { outcome: "success", value: { skipped: true } };
  const previous = await ctx.store.getPluginData("pacing", "state");
  const progress = ctx.inputs?.progress?.value;
  // Without the authoritative log result, do not guess that progress happened.
  if (!progress || !Array.isArray(progress.advanced))
    return { outcome: "success", value: { skipped: true, reason: "no settled quest log" } };
  const next = settleCasePacing(previous?.value, {
    turn: ctx.logicalTurn,
    turnId: ctx.turnId,
    origin: ctx.execution.origin,
    focus: ctx.inputs?.guide?.value?.focus,
    hintUsed: ctx.inputs?.guide?.value?.hintUsed === true,
    guidanceResetAllowed: ctx.inputs?.guide?.value?.guidanceResetAllowed === true,
    progress,
  });
  if (!next) return { outcome: "success", value: { skipped: true } };
  return withPendingProposals({ outcome: "success", value: next }, [
    makeProposal(ctx, new Date().toISOString(), "plugin.data", {
      namespace: "pacing", key: "state", value: next,
    }),
  ]);
}
