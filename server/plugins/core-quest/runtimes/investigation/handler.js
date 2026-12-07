import { planInvestigation, wugangCaseId } from "../../lib/wugang-intent.js";
import { planCasePacing } from "../../lib/wugang-pacing.js";

export default async function handler(ctx) {
  if (ctx.world?.worldRecord?.id !== "wugang-changye")
    return { outcome: "success", value: {} };
  const quest = await ctx.store.getPluginData("quests", wugangCaseId);
  const [state, config, session] = await Promise.all([
    ctx.store.getPluginData("pacing", "state"),
    ctx.store.getPluginData("pacing", "config"),
    ctx.store.getSession(),
  ]);
  const intent = planInvestigation(quest?.value, ctx.playerMessage, ctx.execution?.origin);
  const recovery = planCasePacing({
    quest: quest?.value,
    state: state?.value,
    completedTurns: session.completedPlayerTurns,
    limit: config?.value?.turnLimit,
    origin: ctx.execution?.origin,
    intent,
  });
  return {
    outcome: "success",
    value: {
      caseTurn: {
        ...intent,
        playerAction: String(ctx.playerMessage ?? "").slice(0, 4000),
        origin: ctx.execution?.origin ?? "continuation",
        pacing: recovery.pacing,
        directive: [intent.directive, recovery.directive].filter(Boolean).join("\n"),
      },
    },
  };
}
