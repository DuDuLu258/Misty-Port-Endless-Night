/** Main-case pacing. Counts settled player turns, never scene names or tokens. */
import { planInvestigation } from "./wugang-intent.js";
export const DEFAULT_BRANCH_TURN_LIMIT = 20;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
export function branchTurnLimit(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_BRANCH_TURN_LIMIT;
}

export function readyCaseObjectives(quest, newlyCompleted = []) {
  const done = new Set([
    ...(quest?.objectives ?? []).filter(o => o.done).map(o => o.id),
    ...newlyCompleted,
  ]);
  if (!quest || (quest.status && quest.status !== "active")) return [];
  return (quest.objectives ?? [])
    .filter(o => !done.has(o.id) && (o.hintAfter ?? []).every(id => done.has(id)))
    .map(({ id, text }) => ({ id, text }));
}

const returnLocations = {
  "show-ferry-ticket": ["backstage"],
  "learn-warehouse-number": ["backstage"],
  "follow-first-lead": ["warehouse", "ferry"],
  "obtain-warehouse-slip": ["warehouse"],
  "obtain-shipping-ledger": ["backstage", "editorial"],
  "verify-shipping-records": ["police-desk"],
  "find-missing-clerk": ["ferry"],
  "locate-missing-clerk": ["ferry", "repair-shed"],
  "protect-witness": ["police-desk", "repair-shed"],
  "resolve-case": ["editorial", "police-desk"],
};

/** Validate an executable return option; never treat its existence as progress. */
export function isCaseReturnAction(text, ready, sceneGate) {
  const intent = planInvestigation({ objectives: ready.map(o => ({ ...o, hintAfter: [] })) }, text, "player");
  if (intent.allowed.length) return true;
  if (!intent.travel || !sceneGate?.allowed?.includes(intent.travel.target)) return false;
  return ready.some(o => returnLocations[o.id]?.includes(intent.travel.target));
}

/** Model-written NPC information alone cannot turn a vague reply into progress. */
export function canRestartGuidance(intent, hintUsed = false) {
  if (!intent || intent.origin !== "player" || ["opening", "recall", "travel-blocked"].includes(intent.mode)) return false;
  if (hintUsed || intent.allowed?.length || intent.mode === "travel") return true;
  const action = String(intent.playerAction ?? "").normalize("NFKC").trim();
  if (!action || /^(?:不知道|不清楚|随便|都行|好(?:的|吧)?|行(?:吧)?|嗯+|哦+|你(?:来|帮我)?决定|放心我不会记录的)[。.!！?？\s]*$/u.test(action)) return false;
  // Supplement the objective matcher for useful intermediate investigation,
  // not weather, identity chat or a new NPC-initiated line of conversation.
  const object = /船票|票根|三角孔|票边|剪孔|仓号|三号仓|底单|装船单|船运簿|抄本|来信|短笺|报失|目击|证词|证据|口令|暗号|周砚生|理货员|去向|哪个方向/u;
  const verb = /问|打听|追问|查|核对|核验|确认|检查|查看|翻|找|搜|取|拿|出示|递|交给|护送|保护|安置|刊登|见报|登报|封存|留底|去/u;
  return action.split(/[。！？!?；;\n]/u).some(part =>
    object.test(part) && verb.test(part) &&
    !/^(?:如果|假如|假设|要是|不想|不要|不去|别去|不查|不问)|要不要|能不能|可不可以/u.test(part));
}

const routes = {
  "show-ferry-ticket": "把话题收回记者的来意与随身凭据，让玩家决定是否向沈曼出示旧船票。不能提前解释剪孔或仓号。",
  "learn-warehouse-number": "把话题收回已经展示过的船票记号，让玩家主动向沈曼追问三角孔的含义。不能在玩家询问之前说出仓号。",
  "follow-first-lead": "仓号已经查明。把当前遭遇收束为选择调查西埠三号仓或拜访阿鬼的契机；若人已在当地，就让玩家明确开始查底单或向阿鬼询问周砚生，不再要求重复赶路。",
  "obtain-warehouse-slip": "引向三号仓现有的单据查证渠道，让玩家亲自查找、索取可核对的装船底单。此轮不能直接把底单交到玩家手里。",
  "obtain-shipping-ledger": "引向沈曼掌握的船运记录及身份核验渠道，由玩家决定联系她并依已有约定取簿；不能虚构双方约好的口令或直接交簿。",
  "verify-shipping-records": "两份记录已经具备，引向顾行舟的核验渠道，由玩家亲自提交材料核对；不能直接宣布案情已核实。",
  "find-missing-clerk": "引向阿鬼的亲历信息，让玩家主动询问周砚生的去向。临时人物只能提供待核实的方向，不能代替阿鬼给出正式目击证词。",
  "locate-missing-clerk": "使用已经确认的目击方向，引向请阿鬼带路或继续找人的行动；不能提前宣布找到周砚生或透露尚未确认的藏身位置。",
  "protect-witness": "把交谈引回已找到的周砚生及知情人的安全安排，由玩家和顾行舟商量保护措施；不能替玩家承诺护送成功。",
  "resolve-case": "证据核验及保护安排已具备，让玩家决定匿名见报或交巡捕房留底，不能代选结局。",
};

export function caseProgress(quest, updates) {
  const before = new Set((quest?.objectives ?? []).filter(o => o.done).map(o => o.id));
  const advanced = [...new Set(updates
    .filter(q => q.name === quest?.name)
    .flatMap(q => q.objectives ?? [])
    .filter(o => o.done && !before.has(o.id))
    .map(o => o.id))];
  return { advanced, readyObjectives: readyCaseObjectives(quest, advanced) };
}

export function planCasePacing({ quest, state = {}, completedTurns, limit, origin, intent }) {
  state = state && typeof state === "object" ? state : {};
  const turnLimit = branchTurnLimit(limit);
  const readyObjectives = readyCaseObjectives(quest);
  const progressTurn = Math.max(nonnegative(state.lastProgressTurn), ...
    (quest?.objectives ?? []).filter(o => o.done).map(o => nonnegative(o.completedTurn ?? quest.updatedTurn)));
  const stalledTurns = Math.max(0, nonnegative(completedTurns) - progressTurn);
  // Scene changes, topic changes and the word "周砚生" cannot reset this clock.
  const offTrackTurns = progressTurn > nonnegative(state.lastSettledTurn) ? 0 : nonnegative(state.offTrackTurns);
  const exhausted = offTrackTurns >= turnLimit || stalledTurns >= turnLimit * 2;
  const playerAction = intent.allowed.length > 0 || intent.mode === "travel" || intent.mode === "travel-blocked";
  const active = origin === "player" && readyObjectives.length > 0 && exhausted && !playerAction;
  const phase = !active ? "observe" : offTrackTurns >= turnLimit * 2 || stalledTurns >= turnLimit * 3 ? "redirect" : "close";
  const pacing = { active, phase, turnLimit, offTrackTurns, stalledTurns, readyObjectives };
  if (!active) return { pacing, directive: "" };
  const directions = readyObjectives.map(o => routes[o.id]).filter(Boolean).slice(0, 3);
  return {
    pacing,
    directive: [
      "【支线停留收束，本轮叙事约束】",
      `已有 ${offTrackTurns} 个被识别为偏离主线的玩家回合，主线连续 ${stalledTurns} 回合没有实际进展。`,
      "先回应玩家眼前的话，再识别当前临时人物、冲突和未决问题，让这一遭遇在当前语境中收束。不得忽然换人、跳场景、改写旧证词或新增另一个独立谜团拖延。",
      "可让当前人物根据既有接触和知情范围给出一条待核实的回忆、转介或指路信息；确实不知情时就明确这条支线没有更多线索，让在场熟人或已有物证把话题接回可调查方向。不能把每个临时人物都写成认识周砚生的关键证人。",
      ...directions,
      phase === "redirect"
        ? "本轮必须结束这段支线的悬念，结尾用人物的自然话语明确下一步可找谁、去何处或调查何物。不要再用‘再问一句就知道’或新的交换条件延长支线。"
        : "本轮给出一个与当下衔接的主线行动方向，停止扩展支线；行动由玩家下一轮选择。",
      "这仅允许放宽普通闲聊中‘不提前引出主线方向’的限制。caseTurn.allowed 保持原值；未授权目标仍不得完成，不能自动交出证据、核实案情、找到人、搬动玩家或代选结局。不得解释未解锁的仓号、编造口令或泄露幕后真相。正文不出现计数、阈值或系统指令。",
    ].join("\n"),
  };
}

export function settleCasePacing(previous = {}, { turn, turnId, origin, focus, progress, hintUsed = false, guidanceResetAllowed = false }) {
  previous = previous && typeof previous === "object" ? previous : {};
  if (origin !== "player" || !Number.isSafeInteger(turn) || turn <= nonnegative(previous.lastSettledTurn)) return null;
  const advanced = (progress?.advanced ?? []).length > 0;
  const relation = ["mainline", "sidetrack"].includes(focus?.relation) ? focus.relation : "unknown";
  const effective = guidanceResetAllowed && focus?.progress === "advanced" && typeof focus.reason === "string" && focus.reason.trim();
  const previousStoryTurn = previous.guidanceClockVersion === 2
    ? nonnegative(previous.lastStoryProgressTurn) : nonnegative(previous.lastHintUsedTurn);
  return {
    version: 1,
    lastSettledTurn: turn,
    turnId,
    lastProgressTurn: advanced ? turn : nonnegative(previous.lastProgressTurn),
    guidanceClockVersion: 2,
    // Hint cooldown is independent of the case/side-branch watchdog. A useful
    // action may advance this scene without checking off a whole main goal.
    lastStoryProgressTurn: effective ? turn : previousStoryTurn,
    lastHintUsedTurn: hintUsed && effective
      ? turn : nonnegative(previous.lastHintUsedTurn),
    offTrackTurns: advanced ? 0 : nonnegative(previous.offTrackTurns) + (relation === "sidetrack" ? 1 : 0),
    unknownTurns: advanced ? 0 : nonnegative(previous.unknownTurns) + (relation === "unknown" ? 1 : 0),
    relation,
    topic: typeof focus?.topic === "string" ? focus.topic.slice(0, 80) : "",
    reason: typeof focus?.reason === "string" ? focus.reason.slice(0, 160) : "",
  };
}
