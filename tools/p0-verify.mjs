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
} from "../server/plugins/core-quest/lib/wugang-intent.js";
import {
  allowedSceneIds,
  buildSceneGate,
  matchPlaceScene,
} from "../server/plugins/core-quest/lib/wugang-places.js";
import { evaluateSceneGate } from "../server/plugins/scene-stage/lib/scene-gate.js";
import guard from "../server/plugins/chat-mode-narrator/investigation-guard.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const questsPath = `${here}../server/worlds/wugang-changye/data/quests.yaml`;

// ── 测试夹具 ────────────────────────────────────────────────────────
// 只解析 quests.yaml 里我们关心的形态（id / hintAfter / done），避免依赖 yaml 库。
function makeQuest(doneIds = []) {
  const source = readFileSync(questsPath, "utf8");
  const objectives = [];
  let current = null;
  for (const line of source.split(/\r?\n/)) {
    const idMatch = /^\s{4}- id:\s*(\S+)\s*$/.exec(line);
    if (idMatch) {
      current = { id: idMatch[1], text: idMatch[1], done: false, hintAfter: [], hint: [] };
      objectives.push(current);
      continue;
    }
    const afterMatch = /^\s{6}hintAfter:\s*\[(.+)\]\s*$/.exec(line);
    if (afterMatch && current) {
      current.hintAfter = afterMatch[1]
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      continue;
    }
    const textMatch = /^\s{6}text:\s*(.+)$/.exec(line);
    if (textMatch && current && current.text === current.id) {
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
check("未知地点（环境性描述）放行，不误伤叙事", () => {
  assert.equal(evaluateSceneGate(gateOf([]), "临州街头").allowed, true);
  assert.equal(evaluateSceneGate(gateOf([]), "西埠").allowed, true);
});
check("没有闸门数据时一律放行（向后兼容）", () => {
  assert.equal(evaluateSceneGate(undefined, "西埠三号仓").allowed, true);
});
check("allowed 列表与解锁条件一致", () => {
  assert.deepEqual(allowedSceneIds(doneSetOf([])).sort(), [
    "backstage",
    "dance-floor",
    "editorial",
  ]);
});

console.log("\n[P0-2] 对话不再整段短路");
await checkAsync("guard 返回异步结果并放行叙事", async () => {
  const result = guard({ playerMessage: "我问她票边长什么样" });
  assert.equal(typeof result?.then, "function");
  assert.deepEqual(await result, { skip: false });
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

console.log("\n[P0-4] 抵达叙述仍不能勾掉目标（restrictCaseUpdates 双保险）");
check("allowed 为空时，正文写了\"到达三号仓\"也不落账", () => {
  const quest = makeQuest([]);
  const narrative = "你到达了西埠三号仓门口，门边的灯还亮着。";
  const updates = restrictCaseUpdates([], quest, [], narrative);
  assert.equal(updates.length, 0);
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

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
