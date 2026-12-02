import { planInvestigation, wugangCaseId } from "../../lib/wugang-intent.js";

export default async function handler(ctx) {
  if (ctx.world?.worldRecord?.id !== "wugang-changye")
    return { outcome: "success", value: {} };
  const quest = await ctx.store.getPluginData("quests", wugangCaseId);
  return {
    outcome: "success",
    value: {
      caseTurn: planInvestigation(
        quest?.value,
        ctx.playerMessage,
        ctx.execution?.origin,
      ),
    },
  };
}
