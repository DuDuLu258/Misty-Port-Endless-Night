/** Offline pacing integration tests: no real saves, model requests or server needed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "../server/node_modules/yaml/dist/index.js";
import { z } from "../server/node_modules/zod/index.js";
import Ajv from "../server/node_modules/ajv/dist/2020.js";
import { discoverPluginAt, loadPluginDefinition } from "../server/node_modules/@covel/plugin-loader/src/index.js";
import { scheduleByDag } from "../server/node_modules/@covel/runtime/src/schedule/dag-scheduler.js";
import { getToolContent, getPendingProposals } from "../server/node_modules/@covel/plugin-handlers-utils/src/index.js";
import { planInvestigation, restrictCaseUpdates } from "../server/plugins/core-quest/lib/wugang-intent.js";
import { planCasePacing, settleCasePacing, readyCaseObjectives, caseProgress, isCaseReturnAction, canRestartGuidance } from "../server/plugins/core-quest/lib/wugang-pacing.js";
import investigation from "../server/plugins/core-quest/runtimes/investigation/handler.js";
import log from "../server/plugins/core-quest/runtimes/log/handler.js";
import settle from "../server/plugins/core-quest/runtimes/pacing/handler.js";
import makeGuide from "../server/plugins/guide/tools/generate-guide.js";
import { prepareWugangGuidance, readWugangChoices } from "../server/src/wugang-guidance.js";

const root = fileURLToPath(new URL("../server/", import.meta.url));
const seed = parse(await readFile(new URL("../server/worlds/wugang-changye/data/quests.yaml", import.meta.url), "utf8"))[0];
const quest = (done = []) => ({ ...seed, objectives: seed.objectives.map(o => ({ ...o, done: done.includes(o.id), ...(done.includes(o.id) && { completedTurn: 0 }) })) });
const initial = quest();
const progressed = quest(["show-ferry-ticket", "learn-warehouse-number"]);
const intent = planInvestigation(initial, "这天气真冷", "player");
const focus = topic => ({ relation: "sidetrack", progress: "stalled", topic, reason: "交谈未提供当前调查目标的线索" });
const tick = (state, turn, assessment = focus("临时人物"), advanced = []) => settleCasePacing(state, { turn, turnId: `t${turn}`, origin: "player", focus: assessment, progress: { advanced } });
const plan = (state, completedTurns, q = initial, input = intent, origin = "player") => planCasePacing({ quest: q, state, completedTurns, limit: 2, origin, intent: input });

test("两次已结算支线回合后，下一轮进入收束；之前不提前触发", () => {
  const first = tick(undefined, 1);
  assert.equal(plan(first, 1).pacing.active, false);
  const second = tick(first, 2);
  assert.equal(plan(second, 2).pacing.phase, "close");
});
test("临时人物、题材、地点标题变化不重置计数", () => {
  let state;
  for (const [i, topic] of ["码头盘问陌生人", "后台替人找手帕", "街边小贩的欠账"].entries()) state = tick(state, i + 1, focus(topic));
  assert.equal(state.offTrackTurns, 3);
  assert.equal(plan(state, 3).pacing.active, true);
});
test("重复提主线名字或分类 mainline 不能清掉既有支线停留", () => {
  const state = tick(tick(tick(undefined, 1), 2), 3, { relation: "mainline", topic: "提起周砚生", reason: "提到了名字" });
  assert.equal(state.offTrackTurns, 2);
  assert.equal(plan(state, 3).pacing.active, true);
});
test("支线继续拖延时升级为明确指路，不再不断新增谜团", () => {
  let state;
  for (let turn = 1; turn <= 4; turn++) state = tick(state, turn);
  const result = plan(state, 4);
  assert.equal(result.pacing.phase, "redirect");
  assert.match(result.directive, /必须结束这段支线/);
  assert.match(result.directive, /不能把每个临时人物都写成/);
});
test("缺少模型分类时，以主线长期停滞兜底；旧存档也能生效", () => {
  assert.equal(plan(undefined, 3).pacing.active, false);
  assert.equal(plan(undefined, 4).pacing.active, true);
  assert.equal(plan(undefined, 42, progressed).pacing.phase, "redirect");
});
test("实际主线进展重置计数，闲聊、改标题都不能代替它", () => {
  const state = tick(tick(tick(undefined, 1), 2), 3, focus("临时人物"), ["show-ferry-ticket"]);
  const q = quest(["show-ferry-ticket"]);
  q.objectives[0].completedTurn = 3;
  assert.equal(state.offTrackTurns, 0);
  assert.equal(plan(state, 3, q).pacing.active, false);
});
test("后台、开场、手动重试不增加计数；同一逻辑回合幂等", () => {
  for (const origin of ["continuation", "manual", "background", "recursive", "resume"]) {
    assert.equal(settleCasePacing({}, { turn: 1, origin, focus: focus("支线") }), null);
    assert.equal(plan(tick(tick(undefined, 1), 2), 2, initial, intent, origin).pacing.active, false);
  }
  const state = tick(undefined, 1);
  assert.equal(tick(state, 1), null);
});
test("主线行动和移动回合优先，不用收束指令覆盖玩家决定", () => {
  const state = tick(tick(undefined, 1), 2);
  for (const message of ["我把旧船票给沈曼看", "我现在动身前往百乐门后台。", "我现在动身前往西埠三号仓。"]) {
    const before = planInvestigation(initial, message, "player");
    const result = plan(state, 2, initial, before);
    assert.equal(result.pacing.active, false);
    assert.deepEqual(before.allowed, planInvestigation(initial, message, "player").allowed);
  }
});
test("收束只能指向已解锁目标，不提前泄露仓号或藏身处", () => {
  const state = tick(tick(undefined, 1), 2);
  const result = plan(state, 2);
  assert.deepEqual(result.pacing.readyObjectives.map(o => o.id), ["show-ferry-ticket"]);
  assert.ok(!result.directive.includes("西埠三号仓"));
  assert.ok(!result.directive.includes("江边修船棚"));
  assert.match(result.directive, /未授权目标仍不得完成/);
  assert.deepEqual(restrictCaseUpdates([], initial, [], "沈曼查看了旧船票，并解释了三号仓的剪孔。"), []);
});
test("主线完结后不再收束支线", () => {
  assert.equal(plan(tick(tick(undefined, 1), 2), 50, { ...initial, status: "completed" }).pacing.active, false);
});
test("行动建议使用本轮结算后的目标，不重复刚完成的目标", () => {
  const next = caseProgress(initial, [{ name: initial.name, objectives: [{ id: "show-ferry-ticket", done: true }] }]);
  assert.deepEqual(next.readyObjectives.map(o => o.id), ["learn-warehouse-number"]);
  assert.deepEqual(next.advanced, ["show-ferry-ticket"]);
});
test("回归选项须有可执行对象，禁止纯支线选项和未解锁移动", () => {
  const ready = readyCaseObjectives(initial);
  assert.equal(isCaseReturnAction("我把旧船票出示给沈曼。", ready, intent.sceneGate), true);
  assert.equal(isCaseReturnAction("继续问这个陌生人的欠账", ready, intent.sceneGate), false);
  assert.equal(isCaseReturnAction("我现在动身前往西埠三号仓。", ready, intent.sceneGate), false);
});
test("回归后开始询问阿鬼可记录调查方向；单纯抵达仍不能推进", () => {
  const action = planInvestigation(progressed, "我向阿鬼打听周砚生的去向。", "player");
  const changes = restrictCaseUpdates([], progressed, action.allowed, "你向阿鬼打听周砚生的去向，他先问你和周砚生是什么关系。");
  assert.deepEqual(changes[0].objectives.map(o => o.id), ["follow-first-lead"]);
  assert.deepEqual(restrictCaseUpdates([], progressed, [], "你抵达西埠，走到阿鬼面前。"), []);
});

const guide = makeGuide({ tool: definition => definition, z });
const params = { scene: "临时盘问", recap: "盘问暂时没有得到有用信息。", decision: "接下来如何调查？", focus: focus("临时盘问"), prompts: [{ text: "继续问陌生人的欠账" }, { text: "检查他的衣服" }, { text: "等他再解释一次" }] };
const guideContext = {
  sessionId: "test", turnId: "t3", locale: "zh-CN",
  inputSlots: { investigation: { value: { ...intent, pacing: plan(tick(tick(undefined, 1), 2), 2).pacing } }, caseProgress: { value: caseProgress(initial, []) } },
};
test("引导工具拒绝缺少分类、全部仍困在支线里的选项", async () => {
  await assert.rejects(() => guide.execute({ ...params, focus: undefined }, guideContext), /requires focus/);
  const withoutAuthoredHints = { ...guideContext, inputSlots: { ...guideContext.inputSlots,
    investigation: { value: { ...guideContext.inputSlots.investigation.value, availableHints: [] } } } };
  await assert.rejects(() => guide.execute(params, withoutAuthoredHints), /return action/);
});
test("引导工具接受衔接主线的行动，并返回模型的语义分类", async () => {
  const result = await guide.execute({ ...params, prompts: [{ text: "我把旧船票递给沈曼看。" }, ...params.prompts.slice(0, 2)] }, guideContext);
  assert.equal(getToolContent(result).focus.relation, "sidetrack");
  assert.equal(getPendingProposals(result).length, 1);
});
test("真实前置 handler 输出满足契约，收束不会扩大 allowed", async () => {
  const ctx = { world: { worldRecord: { id: "wugang-changye" } }, playerMessage: "继续问陌生人", execution: { origin: "player" }, store: {
    async getSession() { return { completedPlayerTurns: 2 }; },
    async getPluginData(ns, key) { return { value: ns === "quests" ? initial : key === "config" ? { turnLimit: 2 } : tick(tick(undefined, 1), 2) }; },
  } };
  const result = await investigation(ctx);
  assert.equal(result.value.caseTurn.pacing.active, true);
  assert.deepEqual(result.value.caseTurn.allowed, []);
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(JSON.parse(await readFile(`${root}/plugins/core-quest/schemas/investigation-intent.schema.json`, "utf8")));
  assert.equal(validate(result.value), true, JSON.stringify(validate.errors));
});
test("真实结算 handler 只提交计数 proposal，缺任务日志时不猜测进展", async () => {
  const ctx = { sessionId: "test", turnId: "t1", logicalTurn: 1, world: { worldRecord: { id: "wugang-changye" } }, execution: { origin: "player" }, store: { async getPluginData() { return null; } }, inputs: { progress: { value: { advanced: [] } }, guide: { value: { focus: focus("替临时人物跑腿") } } } };
  const result = await settle(ctx);
  assert.equal(getToolContent(result).value.offTrackTurns, 1);
  assert.equal(getPendingProposals(result)[0].payload.namespace, "pacing");
  assert.equal(getPendingProposals(await settle({ ...ctx, inputs: {} })).length, 0);
});
test("实际任务日志回报的是获授权进展，桥接台词不能伪造进度", async () => {
  const result = await log({ world: { worldRecord: { id: "wugang-changye" } }, inputs: { narrative: { value: "陌生人说你可以找沈曼问问。" }, investigation: { value: { allowed: [] } } }, store: { async listPluginData() { return [{ value: initial }]; } } });
  assert.deepEqual(getToolContent(result).value.caseProgress.advanced, []);
  assert.equal(getPendingProposals(result).length, 0);
});
test("现有回合上限同步给支线控制，修改上限不重置状态或进度", async () => {
  process.env.COVEL_PRODUCT_WORLD = "wugang-changye";
  let limit = 2;
  const rows = new Map([["quests/missing-clerk", { id: "q", value: initial }]]);
  const writes = [];
  const store = {
    async getPluginData(_s, _p, ns, key) { return rows.get(`${ns}/${key}`); },
    async listServerSettings() { return [{ key: "wugang.guidanceTurnLimit", value: limit }]; },
    async withTransaction(fn) { return fn({ async setPluginData(row) { rows.set(`${row.namespace}/${row.key}`, row); writes.push(row); } }); },
  };
  const session = { id: "test", worldId: "wugang-changye", activePlugins: ["world-ir", "core-quest"] };
  await prepareWugangGuidance(store, session, []);
  assert.equal(rows.get("pacing/config").value.turnLimit, 2);
  limit = 5;
  await prepareWugangGuidance(store, session, []);
  assert.equal(rows.get("pacing/config").value.turnLimit, 5);
  assert.ok(writes.every(w => w.namespace === "pacing"));
});
test("中英文插件定义可加载，实际调度按叙事→任务→引导→计数，无依赖环", async () => {
  for (const locale of ["en", "zh-CN"]) {
    const definitions = await Promise.all(["core-quest", "guide", "chat-mode-narrator"].map(async id => loadPluginDefinition(await discoverPluginAt(`${root}/plugins/${id}`), locale)));
    const manifests = definitions.flatMap(d => d.manifests.map(m => m.manifest));
    const result = scheduleByDag(manifests);
    assert.ok(!result.cycle, JSON.stringify(result));
    const order = result.groups.flatMap(g => g.runtimes ?? g).map(r => typeof r === "string" ? r : r.name);
    assert.ok(order.indexOf("core-quest/log") < order.indexOf("guide"), JSON.stringify(order));
    assert.ok(order.indexOf("guide") < order.indexOf("core-quest/pacing"), JSON.stringify(order));
  }
});

test("旧八目标存档迁移到完整十目标，保留原完成记录，不自动补勾任务", async () => {
  process.env.COVEL_PRODUCT_WORLD = "wugang-changye";
  const oldQuest = { ...progressed, guidanceVersion: 1, objectives: progressed.objectives.filter(o => !["verify-shipping-records", "locate-missing-clerk"].includes(o.id)) };
  const savedState = tick(tick(undefined, 1), 2);
  const rows = new Map([["quests/missing-clerk", { id: "q", value: oldQuest }], ["pacing/state", { id: "state", value: savedState }]]);
  const store = {
    async getPluginData(_s, _p, ns, key) { return rows.get(`${ns}/${key}`); },
    async listServerSettings() { return [{ key: "wugang.guidanceTurnLimit", value: 2 }]; },
    async withTransaction(fn) { return fn({ async setPluginData(row) { rows.set(`${row.namespace}/${row.key}`, row); } }); },
  };
  const session = { id: "test", worldId: "wugang-changye", activePlugins: ["world-ir", "core-quest"] };
  await prepareWugangGuidance(store, session, [`${root}/worlds`]);
  const current = rows.get("quests/missing-clerk").value;
  assert.equal(current.guidanceVersion, seed.guidanceVersion);
  assert.equal(current.objectives.length, 10);
  assert.deepEqual(current.objectives.filter(o => o.done).map(o => o.id), ["show-ferry-ticket", "learn-warehouse-number"]);
  assert.deepEqual(rows.get("pacing/state").value, savedState);
});

test("采用旧提示→实际行动→持久化计时→再停滞两回合才显示下一组提示", async () => {
  process.env.COVEL_PRODUCT_WORLD = "wugang-changye";
  const action = "我请沈曼核验周砚生的来信。";
  const context = { ...guideContext, turnId: "t3", store: {
    async listPluginData() { return [{ key: "__turnId", value: "t2" }, { key: "prompt1Text", value: action }]; },
  }, inputSlots: { ...guideContext.inputSlots, investigation: { value: { ...guideContext.inputSlots.investigation.value, origin: "player", playerAction: action } } } };
  const generated = getToolContent(await guide.execute({ ...params,
    focus: { relation: "mainline", progress: "advanced", topic: "核验来信", reason: "沈曼实际核验了来信身份，尚未完成出示船票目标" },
    prompts: [{ text: "我把旧船票递给沈曼看。" }, ...params.prompts.slice(0, 2)],
  }, context));
  assert.equal(generated.hintUsed, true);
  const state = settleCasePacing(tick(tick(undefined, 1), 2), { turn: 3, turnId: "t3", origin: "player", focus: generated.focus, hintUsed: generated.hintUsed, guidanceResetAllowed: generated.guidanceResetAllowed, progress: { advanced: [] } });
  assert.equal(state.lastStoryProgressTurn, 3);
  assert.equal(state.lastHintUsedTurn, 3);
  assert.equal(state.offTrackTurns, 2, "提示冷却不能清掉支线监控计数");
  let current = 3;
  const store = {
    async getPluginData(_s, _p, ns) { return { value: ns === "quests" ? initial : ns === "pacing" ? state : { enteredTurn: 0 } }; },
    async listServerSettings() { return [{ key: "wugang.guidanceTurnLimit", value: 2 }]; },
    async listPluginData() { return [{ key: "__turnId", value: `t${current}` }, ...generated.prompts.map((p, i) => ({ key: `prompt${i + 1}Text`, value: p.text }))]; },
    async queryTurnResults() { return [{ turnId: `t${current}` }]; },
  };
  const session = () => ({ id: "test", worldId: "wugang-changye", phase: "playing", status: "active", completedPlayerTurns: current });
  assert.deepEqual(await readWugangChoices(store, session()), []);
  current = 4;
  assert.deepEqual(await readWugangChoices(store, session()), []);
  current = 5;
  const shown = await readWugangChoices(store, session());
  assert.equal(shown.length, generated.prompts.length);
  assert.ok(shown.some(p => p.text.includes("旧船票")));
});
test("提示行动被拒绝、重复问话或分类不明时，不伪造有效推进", () => {
  const before = { lastSettledTurn: 2, lastStoryProgressTurn: 1, lastHintUsedTurn: 1, offTrackTurns: 2 };
  for (const progress of ["stalled", "unknown", undefined]) {
    const state = settleCasePacing(before, { turn: 3, origin: "player", hintUsed: true, focus: { ...focus("行动未成功"), progress }, progress: { advanced: [] } });
    assert.equal(state.lastStoryProgressTurn, 1);
    assert.equal(state.lastHintUsedTurn, 1);
  }
});
test("生成新菜单或输入不同的话，不会被当成采用上一条提示", async () => {
  const generated = getToolContent(await guide.execute({ ...params, prompts: [{ text: "我把旧船票递给沈曼看。" }, ...params.prompts.slice(0, 2)] }, {
    ...guideContext, turnId: "t3", store: { async listPluginData() { return [{ key: "__turnId", value: "t2" }, { key: "prompt1Text", value: "我把旧船票递给沈曼看。" }]; } },
    inputSlots: { ...guideContext.inputSlots, investigation: { value: { ...guideContext.inputSlots.investigation.value, origin: "player", playerAction: "天气真冷" } } },
  }));
  assert.equal(generated.hintUsed, false);
});

test("即使模型声称 NPC 给了新线索，含糊回应和普通闲聊也不清零", () => {
  let state = { guidanceClockVersion: 2, lastSettledTurn: 21, lastStoryProgressTurn: 21, lastHintUsedTurn: 21, offTrackTurns: 1 };
  for (const [i, playerAction] of ["不知道", "行吧", "今天天气怎么样", "你这里有水吗", "放心我不会记录的"].entries()) {
    const current = { ...intent, origin: "player", playerAction };
    const reset = canRestartGuidance(current, false);
    assert.equal(reset, false, playerAction);
    state = settleCasePacing(state, { turn: 22 + i, origin: "player", focus: { relation: "mainline", progress: "advanced", reason: "NPC 又给了一遍调查方向" }, progress: { advanced: [] }, guidanceResetAllowed: reset });
    assert.equal(state.lastStoryProgressTurn, 21, playerAction);
  }
});
test("明确调查和实际采用提示仍可重新计时，回顾、未解锁移动不可以", () => {
  assert.equal(canRestartGuidance({ ...intent, origin: "player", playerAction: "我核验周砚生的来信。" }), true);
  assert.equal(canRestartGuidance({ ...intent, origin: "player", playerAction: "检查镜台背面的纸条" }, true), true);
  assert.equal(canRestartGuidance({ ...intent, origin: "player", mode: "travel-blocked" }, true), false);
  assert.equal(canRestartGuidance({ ...intent, origin: "player", mode: "recall" }, true), false);
});
test("升级旧计时记录时忽略模型误判的最新回合，保留上次有效提示", () => {
  const state = settleCasePacing({ lastSettledTurn: 24, lastStoryProgressTurn: 24, lastHintUsedTurn: 21 }, {
    turn: 25, origin: "player", focus: { relation: "mainline", progress: "advanced", reason: "NPC 重复指路" }, guidanceResetAllowed: false, progress: { advanced: [] },
  });
  assert.equal(state.lastStoryProgressTurn, 21);
  assert.equal(state.guidanceClockVersion, 2);
});

test("合并兼容：远端自动修复无效选项后仍保留本地分类和主线回归", async () => {
  const result = getToolContent(await guide.execute(params, guideContext));
  assert.ok(result.prompts.some(p => p.text === initial.objectives[0].hint[0].text));
  assert.equal(result.focus.progress, "stalled");
});
test("合并兼容：远端选项修复不会补回本轮已经完成的旧目标", async () => {
  const current = caseProgress(initial, [{ name: initial.name, objectives: [{ id: "show-ferry-ticket", done: true }] }]);
  const result = getToolContent(await guide.execute({ ...params, prompts: [{ text: "我请沈曼解释票边三角孔的含义。" }, ...params.prompts.slice(0, 2)] }, {
    ...guideContext, inputSlots: { ...guideContext.inputSlots, caseProgress: { value: current } },
  }));
  assert.ok(!result.prompts.some(p => p.text === initial.objectives[0].hint[0].text));
});
test("合并兼容：前置 handler 同时保留地点过滤、已披露台账和支线控制", async () => {
  const seen = [];
  const result = await investigation({
    world: { worldRecord: { id: "wugang-changye" } }, execution: { origin: "player" }, playerMessage: "你好。",
    inputs: { scene: { value: { id: "warehouse", name: "西埠三号仓" } } },
    store: {
      async getSession() { return { completedPlayerTurns: 2 }; },
      async getPluginData(ns, key) { return { value: ns === "quests" ? progressed : key === "config" ? { turnLimit: 2 } : tick(tick(undefined, 1), 2) }; },
      async listPluginData(ns) { seen.push(ns); return []; },
      async listTurnMessages() { return [{ role: "assistant", content: "沈曼已经解释了旧船票的三角孔记号。" }]; },
    },
  });
  const value = result.value.caseTurn;
  assert.ok(seen.includes("places"));
  assert.ok(value.availableHints.some(h => h.text.includes("三号仓")));
  assert.ok(!value.availableHints.some(h => h.text.includes("去西埠找阿鬼")));
  assert.match(value.directive, /此前已经讲给玩家听过的话题/);
  assert.equal(value.pacing.active, true);
});
