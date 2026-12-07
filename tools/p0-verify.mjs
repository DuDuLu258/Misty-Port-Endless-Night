/**
 * P0 整改离线回归验证（不启动服务器、不调用模型、不读写玩家数据）。
 *
 * 运行：runtime\node.exe tools\p0-verify.mjs
 *
 * 覆盖：
 *   P0-1 场景权威      —— sceneGate 生成与 resolver 闸门判定
 *   P0-2 对话不复读    —— guard 不再整段接管；chat 回合带反重复条款
 *   P0-3 引导可执行    —— 同义措辞能被识别为动作
 *   P0-4 到达≠推进     —— 移动回合 allowed 恒为空
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  planInvestigation,
  restrictCaseUpdates,
  summarizeDisclosed,
} from "../server/plugins/core-quest/lib/wugang-intent.js";
import {
  allowedSceneIds,
  buildSceneGate,
  matchPlaceScene,
  normalizePlaceRecords,
} from "../server/plugins/core-quest/lib/wugang-places.js";
import { evaluateSceneGate } from "../server/plugins/scene-stage/lib/scene-gate.js";
import guard from "../server/plugins/chat-mode-narrator/investigation-guard.js";
import {
  DEFAULT_SCENE_VIEW,
  FALLBACK_SCENE_VIEW,
  SCENE_DESCRIPTOR_SCHEMA_VERSION,
  registerSceneView,
  registeredSceneViewKinds,
  resetSceneViews,
  sceneDescriptorOf,
  sceneViewKindFor,
  selectSceneView,
  validateSceneDescriptor,
} from "../server/web-dist/linzhou-map/views/contract.js";
import {
  fieldScenes,
  sceneDescriptorSchemaVersion,
} from "../server/web-dist/linzhou-map/field-scenes.js";
import {
  availablePlaces,
  matchLocation,
  places,
  sceneUnlocked,
} from "../server/web-dist/linzhou-map/places.js";
import {
  inferPromptKind,
  repairGuidePrompts,
} from "../server/plugins/guide/lib/prompt-repair.js";
import {
  MODEL_NOT_CONFIGURED_CODE,
  decorateCompletion,
  modelFailureMessage,
  trackModelFailure,
} from "../server/src/lib/model-failure-hint.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const questsPath = `${here}../server/worlds/wugang-changye/data/quests.yaml`;

// ── 测试夹具 ────────────────────────────────────────────────────────
// 只解析 quests.yaml 里我们关心的形态（id / text / hintAfter / hint / done），
// 避免为测试引入 yaml 依赖。
function makeQuest(doneIds = []) {
  const source = readFileSync(questsPath, "utf8");
  const objectives = [];
  let current = null;
  let inHint = false;
  let lastHint = null;
  for (const line of source.split(/\r?\n/)) {
    const idMatch = /^\s{4}- id:\s*(\S+)\s*$/.exec(line);
    if (idMatch) {
      current = {
        id: idMatch[1],
        text: idMatch[1],
        done: false,
        hintAfter: [],
        hint: [],
      };
      objectives.push(current);
      inHint = false;
      lastHint = null;
      continue;
    }
    if (!current) continue;
    if (/^\s{6}hint:\s*$/.test(line)) {
      inHint = true;
      continue;
    }
    if (inHint) {
      const hintText = /^\s{8}- text:\s*(.+)$/.exec(line);
      if (hintText) {
        lastHint = { text: hintText[1].trim() };
        current.hint.push(lastHint);
        continue;
      }
      const sceneTag = /^\s{10}scene:\s*(\S+)\s*$/.exec(line);
      if (sceneTag && lastHint) {
        lastHint.scene = sceneTag[1];
        continue;
      }
      if (/^\s{8,}/.test(line)) continue;
      inHint = false;
      lastHint = null;
    }
    const afterMatch = /^\s{6}hintAfter:\s*\[(.+)\]\s*$/.exec(line);
    if (afterMatch) {
      current.hintAfter = afterMatch[1]
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      continue;
    }
    const textMatch = /^\s{6}text:\s*(.+)$/.exec(line);
    if (textMatch && current.text === current.id) {
      current.text = textMatch[1].trim();
    }
  }
  for (const objective of objectives) {
    objective.done = doneIds.includes(objective.id);
  }
  return { id: "missing-clerk", name: "寻找周砚生", status: "active", objectives };
}

const doneSetOf = (doneIds) => new Set(doneIds);
const plan = (doneIds, text, origin = "player") =>
  planInvestigation(makeQuest(doneIds), text, origin);

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}

/** 异步用例专用（同步的 `check` 捕获不到 Promise 拒绝）。 */
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}

console.log("\n[P0-4] 移动回合不得推进主线目标");
check("开局去西埠三号仓：判为 travel-blocked，allowed 为空", () => {
  const result = plan([], "我现在动身前往西埠三号仓。");
  assert.equal(result.mode, "travel-blocked");
  assert.deepEqual(result.allowed, []);
  assert.equal(result.travel.allowed, false);
  assert.equal(result.travel.target, "warehouse");
});
check("查明仓号后去三号仓：判为 travel，allowed 仍为空（不再顺带勾目标）", () => {
  const result = plan(["show-ferry-ticket", "learn-warehouse-number"], "我现在动身前往西埠三号仓。");
  assert.equal(result.mode, "travel");
  assert.deepEqual(result.allowed, []);
  // 关键回归：整改前这一句会命中 follow-first-lead
  assert.ok(!result.allowed.includes("follow-first-lead"));
});
check("抵达描述在正文里也不会勾掉 follow-first-lead", () => {
  const result = plan(["show-ferry-ticket", "learn-warehouse-number"], "我现在动身前往西埠三号仓。");
  const { allowed } = result;
  assert.deepEqual(allowed, []);
});
check("移动回合的 directive 明确禁止推进与披露", () => {
  const result = plan(["show-ferry-ticket", "learn-warehouse-number"], "我现在动身前往西埠三号仓。");
  assert.match(result.directive, /不得披露该地点的任何线索/);
  assert.match(result.directive, /不得完成任何主线目标/);
});
check("不可达时的 directive 要求只写受阻且不切场景", () => {
  const result = plan([], "我现在动身前往西埠三号仓。");
  assert.match(result.directive, /尚不可达/);
  assert.match(result.directive, /不得切换场景/);
});

console.log("\n[P1-2] 地图上的地点都能被识别（词表补全）");
for (const [text, expectedId] of [
  ["我现在动身前往值夜编辑室。", "editorial"],
  ["我现在动身前往百乐门舞厅。", "dance-floor"],
  ["我现在动身前往百乐门后台。", "backstage"],
  ["我现在动身前往西埠渡口。", "ferry"],
  ["我现在动身前往巡捕房。", "police-desk"],
  ["我现在动身前往江边修船棚。", "repair-shed"],
]) {
  check(`识别「${text}」→ ${expectedId}`, () => {
    assert.equal(matchPlaceScene(text)?.id, expectedId);
  });
}
check("值夜编辑室开局即可抵达", () => {
  const result = plan([], "我现在动身前往值夜编辑室。");
  assert.equal(result.mode, "travel");
  assert.equal(result.travel.allowed, true);
});
check("问句不当作出发", () => {
  assert.notEqual(plan([], "我该去西埠三号仓吗？").mode, "travel");
});
check("旧版地图文案（含\"是否\"）不再被当成出发", () => {
  const legacy =
    "我现在动身前往西埠三号仓。请交代我是否抵达，只有真正到达时才切换当前场景。";
  assert.notEqual(plan([], legacy).mode, "travel");
});

console.log("\n[P0-1] sceneGate：resolver 落库前判定");
const gateOf = (doneIds) => buildSceneGate(doneSetOf(doneIds));
check("开局：百乐门后台放行", () => {
  assert.equal(evaluateSceneGate(gateOf([]), "百乐门后台").allowed, true);
});
check("开局：西埠三号仓被拒绝", () => {
  const verdict = evaluateSceneGate(gateOf([]), "西埠三号仓");
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.sceneId, "warehouse");
});
check("开局：巡捕房被拒绝", () => {
  assert.equal(evaluateSceneGate(gateOf([]), "巡捕房").allowed, false);
});
check("查明仓号后：西埠三号仓放行", () => {
  assert.equal(
    evaluateSceneGate(gateOf(["show-ferry-ticket", "learn-warehouse-number"]), "西埠三号仓").allowed,
    true,
  );
});
check("取得目击证词后：江边修船棚放行", () => {
  assert.equal(evaluateSceneGate(gateOf(["find-missing-clerk"]), "修船棚").allowed, true);
});
check("未取得目击证词时：江边修船棚被拒绝", () => {
  assert.equal(evaluateSceneGate(gateOf([]), "江边修船棚").allowed, false);
});
check("有闸门时，自造地名被拒绝（模型不能用「沿江仓房区」绕开门槛）", () => {
  const verdict = evaluateSceneGate(gateOf([]), "沿江仓房区");
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, "unknown");
});
check("「西埠」按渡口处理；开局未解锁 → locked", () => {
  const verdict = evaluateSceneGate(gateOf([]), "西埠");
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.sceneId, "ferry");
  assert.equal(verdict.reason, "locked");
});
check("没有闸门数据时一律放行（向后兼容）", () => {
  assert.equal(evaluateSceneGate(undefined, "西埠三号仓").allowed, true);
  assert.equal(evaluateSceneGate(undefined, "沿江仓房区").allowed, true);
});
check("allowed 列表与解锁条件一致", () => {
  assert.deepEqual(allowedSceneIds(doneSetOf([])).sort(), [
    "backstage",
    "dance-floor",
    "editorial",
  ]);
});

console.log("\n[S3] 场景常驻 NPC（场景—演员一致性）");
check("sceneGate.known 带出每个场景的常驻 NPC", () => {
  const gate = gateOf([]);
  const byId = (id) => gate.known.find((entry) => entry.id === id);
  assert.deepEqual(byId("backstage").npcs, ["npc-shen-man"]);
  assert.deepEqual(byId("police-desk").npcs, ["npc-gu-xingzhou"]);
  assert.deepEqual(byId("ferry").npcs, ["npc-a-gui"]);
  assert.deepEqual(byId("repair-shed").npcs, ["npc-zhou-yansheng"]);
  assert.deepEqual(byId("warehouse").npcs, []);
});
check("evaluateSceneGate 放行时带出 npcs，拒绝时也带（供 resolver 写库）", () => {
  const allowed = evaluateSceneGate(gateOf([]), "百乐门后台");
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.npcs, ["npc-shen-man"]);

  const locked = evaluateSceneGate(gateOf([]), "巡捕房");
  assert.equal(locked.allowed, false);
  assert.deepEqual(locked.npcs, ["npc-gu-xingzhou"]);
});

console.log("\n[S3] 任务审计与支线过滤");
check("非主线任务上报被丢弃（防止任务日志凭空出现支线）", () => {
  const quest = makeQuest([]);
  const updates = restrictCaseUpdates(
    [{ name: "别的任务", objectives: [{ id: "x", text: "不存在的事", done: true }] }],
    quest,
    [],
    "什么也没发生。",
  );
  assert.deepEqual(updates, []);
});
check("主线更新只返回主线任务，不夹带其它任务", () => {
  const quest = makeQuest([]);
  const updates = restrictCaseUpdates(
    [{ name: "别的任务", objectives: [{ id: "x", text: "不存在的事", done: true }] }],
    quest,
    ["show-ferry-ticket"],
    "她把票接过去，举到灯下。",
  );
  assert.equal(updates.length, 1);
  assert.equal(updates[0].name, quest.name);
  assert.deepEqual(
    updates[0].objectives.map((objective) => objective.id),
    ["show-ferry-ticket"],
  );
});

// 直接调用 cast handler，验证"谁应该在这个场景里"
const { default: castHandler } = await import(
  "../server/plugins/scene-stage/runtimes/cast/handler.js"
);
const castCtx = (npcs, playerMessage = "我问沈曼，昨晚几点") => ({
  turnId: "t1",
  sessionId: "s1",
  logicalTurn: 2,
  playerMessage,
  userSettings: { activeSpeakerCount: 1 },
  world: {
    characters: [
      { id: "npc-shen-man", name: "沈曼", type: "npc", description: "x", fields: {} },
      { id: "npc-gu-xingzhou", name: "顾行舟", type: "npc", description: "y", fields: {} },
    ],
  },
  store: { listTurnMessages: async () => [] },
  pluginData: {
    get: async (namespace, key) =>
      namespace === "stage" && key === "current" ? { npcs } : null,
  },
});
const castIds = (result) => result.content.value.speakers.map((s) => s.id);

await checkAsync("巡捕房名单下，不会选中不在场的沈曼", async () => {
  assert.deepEqual(castIds(await castHandler(castCtx(["npc-gu-xingzhou"]))), []);
});
await checkAsync("巡捕房名单下，选中在场的顾行舟", async () => {
  assert.deepEqual(
    castIds(await castHandler(castCtx(["npc-gu-xingzhou"], "我问顾行舟报失登记"))),
    ["npc-gu-xingzhou"],
  );
});
await checkAsync("场景没有常驻名单时不受限（剧情仍可带人进来）", async () => {
  assert.deepEqual(castIds(await castHandler(castCtx([]))), ["npc-shen-man"]);
});
await checkAsync("旧存档名单里有未建档角色时退化为不受限", async () => {
  assert.deepEqual(
    castIds(await castHandler(castCtx(["npc-zhou-yansheng"]))),
    ["npc-shen-man"],
  );
});

console.log("\n[3D 预留] 场景视图契约");
check("描述符 schema 版本在两个模块间一致", () => {
  assert.equal(SCENE_DESCRIPTOR_SCHEMA_VERSION, 2);
  assert.equal(sceneDescriptorSchemaVersion, SCENE_DESCRIPTOR_SCHEMA_VERSION);
});
check("现有 7 个 2D 场景描述符全部通过校验", () => {
  const ids = Object.keys(fieldScenes);
  assert.equal(ids.length, 7, `场景数: ${ids.length}`);
  for (const id of ids) {
    const descriptor = sceneDescriptorOf(fieldScenes, id);
    assert.ok(descriptor, `${id} 缺少描述符`);
    assert.deepEqual(validateSceneDescriptor(descriptor), [], `${id} 校验失败`);
  }
});
check("未声明 view.kind 时回落 field2d", () => {
  assert.equal(
    sceneViewKindFor(sceneDescriptorOf(fieldScenes, "backstage")),
    DEFAULT_SCENE_VIEW,
  );
  assert.equal(sceneViewKindFor(null), DEFAULT_SCENE_VIEW);
});
check("3D 描述符（model/navmesh/spawn/anchors）被接受", () => {
  const descriptor = {
    view: {
      kind: "world3d",
      model: "scenes/backstage.glb",
      navmesh: "scenes/backstage.navmesh.json",
      spawn: [0, 0, 0],
      camera: { distance: 6, yaw: 0, pitch: 0.5 },
      anchors: { shen: [1.2, 0, -2.4] },
    },
    points: [
      { id: "shen", label: "沈曼", action: "和沈曼交谈" },
      { id: "exit", label: "侧门", action: "打开临州地图" },
    ],
    people: [],
  };
  assert.deepEqual(validateSceneDescriptor(descriptor), []);
  assert.equal(sceneViewKindFor(descriptor), "world3d");
});
check("3D 描述符缺 model 时被拒绝（给内容作者明确提示）", () => {
  const errors = validateSceneDescriptor({ view: { kind: "world3d" }, points: [] });
  assert.ok(
    errors.some((message) => message.includes("view.model")),
    JSON.stringify(errors),
  );
});
check("互动点缺少 id/label/action 时报错（渲染器无关字段必须完整）", () => {
  const errors = validateSceneDescriptor({
    spawn: [0, 0],
    floor: [[0, 0], [10, 0], [10, 10]],
    points: [{ id: "shen" }],
  });
  assert.ok(errors.some((message) => message.includes("label")), JSON.stringify(errors));
  assert.ok(errors.some((message) => message.includes("action")), JSON.stringify(errors));
});
check("未知视图类型回落到 placeholder，而不是抛错或白屏", () => {
  resetSceneViews();
  assert.equal(selectSceneView("world3d"), null, "未注册时应返回 null");
  registerSceneView(FALLBACK_SCENE_VIEW, () => ({ destroy() {} }));
  assert.equal(
    typeof selectSceneView("world3d"),
    "function",
    "注册 placeholder 后应回落到它",
  );
  registerSceneView("field2d", () => ({ destroy() {} }));
  assert.deepEqual(registeredSceneViewKinds().sort(), ["field2d", "placeholder"]);
  assert.equal(typeof selectSceneView("field2d"), "function");
  resetSceneViews();
});

console.log("\n[P0-2] 对话不再整段短路");
await checkAsync("guard 不再接管任何回合", async () => {
  assert.deepEqual(await guard({ playerMessage: "我问她票边长什么样" }), { skip: false });
});
check("guard 返回 Promise（框架以 guard(ctx).then(...) 调用）", () => {
  const result = guard({ playerMessage: "x" });
  assert.equal(typeof result?.then, "function", "guard 必须是 async 函数，否则 chat-mode-narrator 整轮失败");

});
await checkAsync("当前运行内核能调用叙事 guard", async () => {
  const { executeAgentGuard } = await import("../server/node_modules/@covel/runtime/src/agent-loop/turn-agent-guard.js");
  const manifest = { name: "chat-mode-narrator", pluginId: "chat-mode-narrator", description: "Guard compatibility check", stage: "narrative", runtimeType: "agent" };
  const result = await executeAgentGuard({
    manifest,
    input: { sessionId: "guard-check", turnId: "guard-check", playerMessage: "", origin: "continuation" },
    loaded: { manifest, guard },
    deps: {},
    executionContext: { executionId: "guard-check", origin: "continuation", countPolicy: "none" },
    createRecursiveCall: () => async () => { throw new Error("Unexpected recursive call"); },
    recursionDepth: 0,
    startTime: Date.now(), runId: "guard-check", timeoutMs: 1000,
  });
  assert.equal(result, undefined);
});
check("chat 回合的 directive 含反重复条款", () => {
  const result = plan(["show-ferry-ticket", "learn-warehouse-number", "follow-first-lead"], "你好。");
  assert.equal(result.mode, "chat");
  assert.match(result.directive, /不得复述/);
  assert.match(result.directive, /重复追问同一件事/);
});
check("chat 回合不授权任何目标", () => {
  const result = plan(["show-ferry-ticket"], "今天天气真冷。");
  assert.deepEqual(result.allowed, []);
});

console.log("\n[S2] 已披露话题台账");
const seenTicket =
  "亮处能看清票边那两个缺口——一个圆孔，旁边还有一个三角。西埠三号仓的夜班才这样剪票。";
check("从助手正文里认出已讲过的话题", () => {
  const topics = summarizeDisclosed([seenTicket, "她把票还给你。"]);
  assert.deepEqual(
    topics.map((topic) => topic.id),
    ["ticket"],
  );
});
check("没有历史时台账为空", () => {
  assert.deepEqual(summarizeDisclosed([]), []);
  assert.deepEqual(summarizeDisclosed(undefined), []);
});
check("chat 回合的 directive 带上已披露话题与反重复要求", () => {
  const result = planInvestigation(
    makeQuest(["show-ferry-ticket"]),
    "她刚才说什么来着？",
    "player",
    [seenTicket],
  );
  assert.equal(result.mode, "chat");
  assert.match(result.directive, /此前已经讲给玩家听过的话题/);
  assert.match(result.directive, /旧船票与票边的记号/);
  assert.match(result.directive, /不要重复原来的解释/);
});
check("动作回合不施加已披露条款（避免压制新信息）", () => {
  const result = planInvestigation(
    makeQuest([]),
    "把旧船票递给她看。",
    "player",
    [seenTicket],
  );
  assert.equal(result.mode, "action");
  assert.doesNotMatch(result.directive, /此前已经讲给玩家听过的话题/);
});

console.log("\n[引导] caseTurn.availableHints 提供下一步可执行的动作参考句");
check("动作回合带出可用目标的 hint 文案", () => {
  const result = plan([], "把旧船票递给她看。");
  assert.equal(result.mode, "action");
  assert.ok(result.availableHints.length >= 1, JSON.stringify(result.availableHints));
  assert.equal(result.availableHints[0].objectiveId, "show-ferry-ticket");
  assert.match(result.availableHints[0].text, /船票/);
});
check("chat 回合同样带出下一步可用动作（guide 是为下一轮生成选项的）", () => {
  const result = plan(["show-ferry-ticket"], "今天天气真冷。");
  assert.equal(result.mode, "chat");
  assert.ok(result.availableHints.some((hint) => hint.objectiveId === "learn-warehouse-number"));
  assert.deepEqual(result.allowed, []);
});
check("目标全部完成时没有 availableHints", () => {
  const all = [
    "show-ferry-ticket",
    "learn-warehouse-number",
    "follow-first-lead",
    "obtain-warehouse-slip",
    "obtain-shipping-ledger",
    "verify-shipping-records",
    "find-missing-clerk",
    "locate-missing-clerk",
    "protect-witness",
    "resolve-case",
  ];
  assert.deepEqual(plan(all, "你好。").availableHints, []);
});

console.log("\n[P0-3] 同义措辞能被识别为动作");
check("「把船票放到镜台上」= 出示船票", () => {
  const result = plan([], "把那张剪过的旧船票放到镜台上。");
  assert.equal(result.mode, "action");
  assert.deepEqual(result.allowed, ["show-ferry-ticket"]);
});
check("「递给她看」= 出示船票", () => {
  const result = plan([], "我把船票递给她看。");
  assert.deepEqual(result.allowed, ["show-ferry-ticket"]);
});
check("「问她票边的剪痕是什么意思」= 追问记号", () => {
  const result = plan(["show-ferry-ticket"], "我问她票边的剪痕是什么意思。");
  assert.deepEqual(result.allowed, ["learn-warehouse-number"]);
});
check("「面孔」不会误命中记号规则", () => {
  const result = plan(["show-ferry-ticket"], "我看着她的面孔，问她是不是累了。");
  assert.deepEqual(result.allowed, []);
});

console.log("\n[引导] 提示按当前场景过滤");
const atWarehouse = { id: "warehouse", name: "西埠三号仓" };
const atFerry = { id: "ferry", name: "西埠渡口" };
const followLeadQuest = ["show-ferry-ticket", "learn-warehouse-number"];
const hintsAt = (scene) =>
  planInvestigation(makeQuest(followLeadQuest), "嗯。", "player", [], scene)
    .availableHints;

check("在仓库时，给出仓库相关提示，不再让你去西埠找阿鬼", () => {
  const texts = hintsAt(atWarehouse).map((hint) => hint.text);
  assert.ok(texts.some((text) => text.includes("装船底单")), JSON.stringify(texts));
  assert.ok(
    !texts.some((text) => text.includes("找阿鬼")),
    `不应提示去西埠找阿鬼：${JSON.stringify(texts)}`,
  );
});
check("在渡口时，给出找阿鬼的提示，不给仓库提示", () => {
  const texts = hintsAt(atFerry).map((hint) => hint.text);
  assert.ok(texts.some((text) => text.includes("阿鬼")), JSON.stringify(texts));
  assert.ok(
    !texts.some((text) => text.includes("装船底单")),
    `不应给仓库提示：${JSON.stringify(texts)}`,
  );
});
check("没有场景信息时保留全部提示（向后兼容）", () => {
  assert.equal(hintsAt(null).length, 2);
});
check("老存档只有哈希 sceneId 时，按场景名解析出地点 id", () => {
  const texts = hintsAt({ id: "loc-77e60891", name: "西埠三号仓" }).map(
    (hint) => hint.text,
  );
  assert.ok(texts.some((text) => text.includes("装船底单")), JSON.stringify(texts));
  assert.ok(
    !texts.some((text) => text.includes("找阿鬼")),
    `老存档也必须过滤：${JSON.stringify(texts)}`,
  );
});
check("阿鬼在身边时，提供「问身边阿鬼」的提示而非「去渡口找」", () => {
  // find-missing-clerk 需要 follow-first-lead 已完成
  const quest = ["show-ferry-ticket", "learn-warehouse-number", "follow-first-lead"];
  const texts = planInvestigation(makeQuest(quest), "嗯。", "player", [], atWarehouse)
    .availableHints.map((hint) => hint.text);
  assert.ok(texts.some((text) => text.includes("身边的阿鬼")), JSON.stringify(texts));
});

console.log("\n[引导] 弱证据兜底（人在现场时不再卡死）");
check("已站在仓库里、正文没写「抵达」也能完成 follow-first-lead", () => {
  const quest = makeQuest(["show-ferry-ticket", "learn-warehouse-number"]);
  const narrative =
    "门缝外的人影挪了一步，蜡印那层亮光被踩进阴影里。阿鬼仍贴着门框，肩没动。";
  const updates = restrictCaseUpdates([], quest, ["follow-first-lead"], narrative);
  assert.equal(updates.length, 1, JSON.stringify(updates));
  assert.deepEqual(
    updates[0].objectives.map((objective) => objective.id),
    ["follow-first-lead"],
  );
  assert.equal(updates[0].objectives[0].evidence, "weak");
});
check("正文明确写了「抵达」时用强证据（不标记 weak）", () => {
  const quest = makeQuest(["show-ferry-ticket", "learn-warehouse-number"]);
  const narrative = "你到达了西埠三号仓，仓门边的灯还亮着。";
  const updates = restrictCaseUpdates([], quest, ["follow-first-lead"], narrative);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].objectives[0].evidence, undefined);
});
check("正文没提到相关名词时不落账（弱证据也有底线）", () => {
  const quest = makeQuest(["show-ferry-ticket", "learn-warehouse-number"]);
  const narrative = "沈曼低头理了理披肩，没有回答。";
  const updates = restrictCaseUpdates([], quest, ["follow-first-lead"], narrative);
  assert.deepEqual(updates, []);
});

console.log("\n[P0-4] 抵达叙述仍不能勾掉目标（restrictCaseUpdates 双保险）");
check("allowed 为空时，正文写了\"到达三号仓\"也不落账", () => {
  const quest = makeQuest([]);
  const narrative = "你到达了西埠三号仓门口，门边的灯还亮着。";
  const updates = restrictCaseUpdates([], quest, [], narrative);
  assert.equal(updates.length, 0);
});
check("正文只写「把票接过去」也算完成出示（证据词不能太窄）", () => {
  const quest = makeQuest([]);
  const narrative =
    "她把票接过去，指尖在纸边捏了捏，随后举到化妆镜旁那盏灯下。";
  const updates = restrictCaseUpdates([], quest, ["show-ferry-ticket"], narrative);
  assert.equal(updates.length, 1, JSON.stringify(updates));
  assert.deepEqual(
    updates[0].objectives.map((objective) => objective.id),
    ["show-ferry-ticket"],
  );
});

console.log("\n[契约] caseTurn 符合 investigation-intent@1 schema");
const schemaPath = `${here}../server/plugins/core-quest/schemas/investigation-intent.schema.json`;
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
const caseTurnSchema = schema.properties.caseTurn;
function assertConforms(value, objectSchema, path = "caseTurn") {
  const props = objectSchema.properties ?? {};
  for (const key of Object.keys(value)) {
    assert.ok(props[key], `${path}.${key} 不在 schema 中（additionalProperties:false）`);
  }
  for (const key of objectSchema.required ?? []) {
    assert.ok(key in value, `${path} 缺少必填字段 ${key}`);
  }
  return true;
}
check("travel 回合的 caseTurn 字段全部在 schema 内", () => {
  const result = plan(["show-ferry-ticket", "learn-warehouse-number"], "我现在动身前往西埠三号仓。");
  assertConforms(result, caseTurnSchema);
  assert.ok(caseTurnSchema.properties.mode.enum.includes(result.mode));
  assertConforms(result.travel, { properties: caseTurnSchema.properties.travel.properties, required: caseTurnSchema.properties.travel.required }, "caseTurn.travel");
});
check("sceneGate 字段全部在 schema 内", () => {
  const { sceneGate } = plan([], "你好。");
  const gateSchema = caseTurnSchema.properties.sceneGate;
  assertConforms(sceneGate, gateSchema, "caseTurn.sceneGate");
  assertConforms(sceneGate.known[0], { properties: gateSchema.properties.known.items.properties, required: gateSchema.properties.known.items.required }, "caseTurn.sceneGate.known[0]");
});
check("所有 mode 取值都在 enum 内", () => {
  const enumValues = caseTurnSchema.properties.mode.enum;
  for (const result of [
    plan([], "", "continuation"),
    plan([], "你好。"),
    plan([], "我把船票递给她看。"),
    plan(["show-ferry-ticket"], "之前我们说过什么？"),
    plan([], "我现在动身前往值夜编辑室。"),
    plan([], "我现在动身前往西埠三号仓。"),
  ]) {
    assert.ok(enumValues.includes(result.mode), `mode=${result.mode} 不在 enum 内`);
  }
});
check("availableHints 字段符合 schema", () => {
  const result = plan([], "把旧船票递给她看。");
  const hintSchema = caseTurnSchema.properties.availableHints.items;
  assert.ok(result.availableHints.length >= 1);
  for (const hint of result.availableHints) {
    assertConforms(hint, hintSchema, "caseTurn.availableHints[i]");
  }
});

console.log("\n[P0-1] resolver 落库前真的会拒绝（直接调用 handler）");
const { default: resolver } = await import(
  "../server/plugins/scene-stage/runtimes/resolver/handler.js"
);
const fakeCtx = (location, gate) => ({
  triggerEvent: { topic: "scene.set", data: { location, timeOfDay: "night" } },
  pluginData: { get: async () => null },
  inputs: gate ? { caseTurn: { value: { sceneGate: gate } } } : undefined,
  turnId: "t1",
  logicalTurn: 2,
  execution: { origin: "player" },
});
await checkAsync("未解锁地点：handler 返回 rejected=scene-gate，不产出 stage proposal", async () => {
  const result = await resolver(fakeCtx("西埠三号仓", gateOf([])));
  assert.equal(result.value.rejected, "scene-gate");
  assert.equal(result.value.requested, "西埠三号仓");
  assert.equal(result.value.sceneId, "warehouse");
  assert.equal(result.proposals, undefined);
});
await checkAsync("已解锁地点：handler 不拒绝", async () => {
  let result;
  try {
    result = await resolver(fakeCtx("百乐门后台", gateOf([])));
  } catch {
    result = { threw: true };
  }
  assert.ok(!result?.value?.rejected);
});
await checkAsync("没有 caseTurn 时向后兼容，不拒绝", async () => {
  let result;
  try {
    result = await resolver(fakeCtx("西埠三号仓", undefined));
  } catch {
    result = { threw: true };
  }
  assert.ok(!result?.value?.rejected);
});

// ── 世界数据 places@1：地点表的单一真相 ─────────────────────────────
const importedPlaces = normalizePlaceRecords([
  { key: "a", value: { id: "a", name: "甲地", aliases: ["甲地"], unlockAfter: [], npcs: ["npc-a"] } },
  { key: "b", value: { id: "b", name: "乙地", aliases: ["乙地"], unlockAfter: ["obj-1"], npcs: [] } },
]);

check("导入的地点记录能还原成地点表", () => {
  assert.equal(importedPlaces.length, 2);
  assert.equal(importedPlaces[1].unlockAfter[0], "obj-1");
  assert.deepEqual(importedPlaces[0].npcs, ["npc-a"]);
});

check("没有导入数据时 normalizePlaceRecords 返回 null（回退常量）", () => {
  assert.equal(normalizePlaceRecords([]), null);
  assert.equal(normalizePlaceRecords(undefined), null);
  assert.equal(buildSceneGate(new Set()).known.length, 7);
});

check("注入地点表决定 sceneGate 的 known/allowed", () => {
  const gate = buildSceneGate(new Set(["obj-1"]), importedPlaces);
  assert.deepEqual(gate.allowed, ["a", "b"]);
  assert.deepEqual(gate.known.map((entry) => entry.id), ["a", "b"]);
  assert.deepEqual(gate.known[0].npcs, ["npc-a"]);
  assert.deepEqual(gate.allowed, allowedSceneIds(new Set(["obj-1"]), importedPlaces));
});

check("注入地点表决定名称匹配与跑图判定", () => {
  assert.equal(matchPlaceScene("我现在去甲地", importedPlaces)?.id, "a");
  assert.equal(matchPlaceScene("我现在去乙地", importedPlaces)?.id, "b");
  const plan = planInvestigation(
    makeQuest([]),
    "我前往甲地。",
    "player",
    [],
    null,
    importedPlaces,
  );
  assert.equal(plan.travel?.target, "a");
});

check("前端 places.js 由世界数据生成且保持同步", () => {
  assert.equal(places.length, 5);
  const scenes = places.flatMap((place) => place.scenes);
  assert.equal(scenes.length, 7);
  assert.equal(matchLocation("西埠三号仓")?.id, "warehouse");
  assert.equal(matchLocation("西埠")?.id, "ferry");
  assert.equal(matchLocation("百乐门后台")?.id, "backstage");
  assert.ok(sceneUnlocked({ requires: "a" }, new Set(["a"])));
  assert.ok(!sceneUnlocked({ requiresAll: ["a", "b"] }, new Set(["a"])));
  // 江边节点默认隐藏，凭目击证词出现
  assert.ok(!availablePlaces(new Set(), "").some((place) => place.id === "river"));
  assert.ok(
    availablePlaces(new Set(["find-missing-clerk"]), "").some(
      (place) => place.id === "river",
    ),
  );
});

await checkAsync("前端 places.js 已按 places.yaml 重新生成（未手改）", async () => {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, ["tools/gen-places.mjs", "--check"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, (result.stderr || result.stdout || "").trim());
});

// ── guide 快捷选项的确定性整理 ──────────────────────────────────────
const hintTurn = {
  availableHints: [
    { text: "我拿出旧船票给沈曼看。", scene: "backstage" },
    { text: "我问沈曼票边的三角孔指向哪里。", scene: "backstage" },
  ],
};

check("重复选项会被去掉（忽略标点空白）", () => {
  const repaired = repairGuidePrompts(
    [
      { text: "把旧船票递给沈曼。" },
      { text: "把旧船票递给沈曼" },
      { text: "问沈曼昨晚谁来过。" },
      { text: "去后台门口看看。" },
    ],
    null,
  );
  assert.equal(repaired.length, 3);
  assert.equal(repaired[0].text, "把旧船票递给沈曼。");
});

check("没被覆盖的 availableHints 会原样补进选项", () => {
  const repaired = repairGuidePrompts(
    [
      { text: "问沈曼昨晚谁来过。" },
      { text: "去后台门口看看。" },
      { text: "等沈曼先开口。" },
    ],
    hintTurn,
  );
  const texts = repaired.map((prompt) => prompt.text);
  // 原样保留：core-quest 用精确文本匹配
  assert.ok(texts.includes("我拿出旧船票给沈曼看。"));
  assert.ok(texts.includes("我问沈曼票边的三角孔指向哪里。"));
  assert.ok(repaired.length <= 6);
});

check("模型已经写入的提示不会重复添加", () => {
  const repaired = repairGuidePrompts(
    [
      { text: "我拿出旧船票给沈曼看。" },
      { text: "我问沈曼票边的三角孔指向哪里。" },
      { text: "先看看四周。" },
    ],
    hintTurn,
  );
  assert.equal(repaired.length, 3);
});

check("选项不足 3 条时用通用动作补齐", () => {
  const repaired = repairGuidePrompts([{ text: "等一下。" }], null);
  assert.ok(repaired.length >= 3);
  assert.ok(repaired.every((prompt) => prompt.text.trim().length > 0));
});

check("选项最多 6 条", () => {
  const many = Array.from({ length: 9 }, (_, index) => ({
    text: `这是第 ${index + 1} 条不同的行动短句。`,
  }));
  assert.equal(repairGuidePrompts(many, hintTurn).length, 6);
});

check("kind 推断：问句/移动/社交/默认", () => {
  assert.equal(inferPromptKind("问她昨晚看到了什么？"), "ask");
  assert.equal(inferPromptKind("前往西埠渡口找阿鬼。"), "act");
  assert.equal(inferPromptKind("把旧船票递给沈曼。"), "social");
  assert.equal(inferPromptKind("看一眼化妆台。"), "observe");
});

// ── 模型未配置时的失败文案 ──────────────────────────────────────────
check("missing_key / invalid_key 记为模型失败，其他不算", () => {
  const state = { modelUnconfigured: false };
  trackModelFailure(state, "runtime.failed", { errorKind: "missing_key" });
  assert.equal(state.modelUnconfigured, true);
  const other = { modelUnconfigured: false };
  trackModelFailure(other, "runtime.failed", { errorKind: "timeout" });
  assert.equal(other.modelUnconfigured, false);
});

check("未提交的失败回合换成可执行提示，原信息保留在 detail", () => {
  const state = { modelUnconfigured: true };
  const decorated = decorateCompletion(
    state,
    "execution.completed",
    { committed: false, error: "Story runtime chat-mode-narrator failed; the action was not committed." },
    "zh-CN",
  );
  assert.equal(decorated.errorCode, MODEL_NOT_CONFIGURED_CODE);
  assert.equal(decorated.error, modelFailureMessage("zh-CN"));
  assert.match(decorated.error, /游戏设置/);
  assert.equal(decorated.detail, "Story runtime chat-mode-narrator failed; the action was not committed.");
});

check("已提交 / 非模型失败 / 其他事件不改文案", () => {
  const state = { modelUnconfigured: true };
  const committed = { committed: true, error: "commit failed" };
  assert.equal(decorateCompletion(state, "execution.completed", committed, "zh-CN"), committed);
  const noFailure = { modelUnconfigured: false };
  const untouched = { committed: false, error: "other" };
  assert.equal(decorateCompletion(noFailure, "execution.completed", untouched, "zh-CN"), untouched);
  assert.deepEqual(
    decorateCompletion(state, "runtime.failed", { error: "x" }, "zh-CN"),
    { error: "x" },
  );
});

check("英文会话给英文提示", () => {
  assert.match(modelFailureMessage("en-US"), /Providers & models/);
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
