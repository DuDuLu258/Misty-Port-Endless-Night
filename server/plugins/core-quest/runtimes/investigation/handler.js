import { planInvestigation, wugangCaseId } from "../../lib/wugang-intent.js";
import { normalizePlaceRecords } from "../../lib/wugang-places.js";
import { planCasePacing } from "../../lib/wugang-pacing.js";

/**
 * 读取建存档时导入的地点表（世界数据 `places@1`）。
 * 旧存档没有这份数据，返回 null 让 lib 回退到内置常量。
 *
 * @param {import("@covel/plugin-handlers-utils").PluginFunctionContext} ctx
 */
async function importedPlaces(ctx) {
  try {
    const rows = await ctx.store?.listPluginData?.("places");
    return normalizePlaceRecords(rows ?? []);
  } catch {
    return null;
  }
}

/**
 * 读取最近几轮助手正文，供「已披露话题台账」使用（S2）。
 *
 * 只看 assistant 消息：玩家自己的话不算"已经讲给玩家听过的内容"。
 * 失败时退化为空数组 —— 台账是增益功能，不能因为它让整个回合失败。
 *
 * @param {import("@covel/plugin-handlers-utils").PluginFunctionContext} ctx
 * @returns {Promise<string[]>}
 */
async function recentAssistantTexts(ctx) {
  try {
    const messages = (await ctx.store?.listTurnMessages?.(24)) ?? [];
    return messages
      .filter(
        (message) =>
          message &&
          message.role === "assistant" &&
          typeof message.content === "string" &&
          message.content.trim(),
      )
      .map((message) => message.content.slice(0, 1200));
  } catch {
    return [];
  }
}
export default async function handler(ctx) {
  if (ctx.world?.worldRecord?.id !== "wugang-changye")
    return { outcome: "success", value: {} };
  const [quest, history, places, state, config, session] = await Promise.all([
    ctx.store.getPluginData("quests", wugangCaseId),
    recentAssistantTexts(ctx),
    importedPlaces(ctx),
    ctx.store.getPluginData("pacing", "state"),
    ctx.store.getPluginData("pacing", "config"),
    ctx.store.getSession?.() ?? { completedPlayerTurns: Math.max(0, (ctx.logicalTurn ?? 1) - 1) },
  ]);
  const intent = planInvestigation(
    quest?.value, ctx.playerMessage, ctx.execution?.origin,
    history, ctx.inputs?.scene?.value, places,
  );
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
