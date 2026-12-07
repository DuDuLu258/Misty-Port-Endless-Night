/** Offline regression: no model requests and no player-save reads or writes. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readWugangChoices, currentGuideChoices } from "../server/src/wugang-guidance.js";
import { WUGANG_GUIDANCE_SERVER_SETTING } from "../server/node_modules/@covel/shared/src/index.js";
import { readWugangChoices as readTsChoices } from "../server/src/wugang-guidance.ts";

process.env.COVEL_PRODUCT_WORLD = "wugang-changye";
const session = {
  id: "test-session", worldId: "wugang-changye", phase: "playing",
  status: "active", completedPlayerTurns: 42,
};
function fixture({ turn = 42, entered = 38, completed = 6, limit = 2, storyProgress = 0, hintUsed = 0, trackedTurn = 0, clockVersion = 2, guideTurn = "turn-42", latest = "turn-42", prompts = ["问抬桶人把桶交给谁", "检查桶底的断绳头"] } = {}) {
  const quest = {
    id: "missing-clerk", name: "寻找周砚生", description: "调查失踪案", status: "active",
    objectives: [
      { id: "learn-warehouse-number", text: "查明仓号", done: true, completedTurn: completed, hint: [{ text: "查仓号" }] },
      { id: "follow-first-lead", text: "选择调查线", done: false, hintAfter: ["learn-warehouse-number"], hint: [{ text: "我去西埠三号仓查底单" }] },
    ],
  };
  const data = { __turnId: guideTurn, ...Object.fromEntries(prompts.map((text, i) => [`prompt${i + 1}Text`, text])) };
  return {
    session: { ...session, completedPlayerTurns: turn }, quest, data,
    store: {
      async getPluginData(_sid, plugin, namespace) {
        return { value: namespace === "pacing" ? { lastSettledTurn: trackedTurn, guidanceClockVersion: clockVersion, lastStoryProgressTurn: storyProgress, lastHintUsedTurn: hintUsed } : plugin === "core-quest" ? quest : { enteredTurn: entered } };
      },
      async listServerSettings() { return [{ key: WUGANG_GUIDANCE_SERVER_SETTING.key, value: limit }]; },
      async listPluginData() { return Object.entries(data).map(([key, value]) => ({ key, value })); },
      async queryTurnResults(_sid, options) {
        assert.equal(options.commitStatus, "committed");
        assert.equal(options.newestFirst, true);
        assert.ok(!options.origins.includes("background"));
        return latest ? [{ turnId: latest }] : [];
      },
    },
  };
}
async function choices(options) {
  const f = fixture(options);
  return readWugangChoices(f.store, f.session);
}

test("42 回合取当前剧情选项，不再显示任务种子中的旧地点", async () => {
  assert.deepEqual((await choices()).map(x => x.text), ["问抬桶人把桶交给谁", "检查桶底的断绳头"]);
});
test("下一回合剧情变化时，按钮和 ID 一同更新", async () => {
  const first = await choices();
  const next = await choices({ turn: 43, guideTurn: "turn-43", latest: "turn-43", prompts: ["请阿鬼辨认绳结的来处"] });
  assert.equal(next[0].text, "请阿鬼辨认绳结的来处");
  assert.notEqual(first[0].id, next[0].id);
});
test("设置两回合时，一回合不提示、第二回合提示", async () => {
  assert.deepEqual(await choices({ turn: 39 }), []);
  assert.equal((await choices({ turn: 40 })).length, 2);
});
test("新场景重新计时", async () => {
  assert.deepEqual(await choices({ entered: 41 }), []);
});
test("新主线进展重新计时", async () => {
  assert.deepEqual(await choices({ completed: 41 }), []);
});
test("同场景、任务未勾选时，有效提示行动后也重新等待两回合", async () => {
  assert.deepEqual(await choices({ turn: 42, hintUsed: 42 }), []);
  assert.deepEqual(await choices({ turn: 43, hintUsed: 42 }), []);
  assert.equal((await choices({ turn: 44, hintUsed: 42 })).length, 2);
});
test("手动输入带来实质进展也重新计时，不依赖点击提示", async () => {
  assert.deepEqual(await choices({ turn: 42, storyProgress: 42 }), []);
  assert.deepEqual(await choices({ turn: 43, storyProgress: 42 }), []);
  assert.equal((await choices({ turn: 44, storyProgress: 42 })).length, 2);
});
test("新提示的文字或标题变化本身不重置计数", async () => {
  assert.equal((await choices({ turn: 43, guideTurn: "turn-43", latest: "turn-43", prompts: ["另一组选项"] })).length, 1);
});
test("设置较大上限或无效值回退默认值时，不提前提示", async () => {
  assert.deepEqual(await choices({ limit: 20 }), []);
  assert.deepEqual(await choices({ turn: 40, limit: -1 }), []);
  assert.equal((await choices({ turn: 41, limit: -1 })).length, 2);
});
test("当前引导失败或延迟时，不沿用上回合的选项", async () => {
  assert.deepEqual(await choices({ guideTurn: "turn-41" }), []);
  assert.deepEqual(await choices({ latest: null }), []);
  assert.deepEqual(await choices({ prompts: [] }), []);
});
test("空值、非文字和重复选项被过滤", () => {
  assert.deepEqual(currentGuideChoices({ __turnId: "t", prompt1Text: " 问阿鬼 ", prompt2Text: "问阿鬼", prompt3Text: " ", prompt4Text: {}, prompt6Text: "检查绳头" }, "t").map(x => x.text), ["问阿鬼", "检查绳头"]);
  assert.deepEqual(currentGuideChoices({}, undefined), []);
});
test("已完成任务、暂停会话和非本项目会话不显示提示", async () => {
  const f = fixture();
  f.quest.status = "completed";
  assert.deepEqual(await readWugangChoices(f.store, f.session), []);
  assert.deepEqual(await readWugangChoices(f.store, { ...f.session, status: "paused" }), []);
  assert.deepEqual(await readWugangChoices(f.store, { ...f.session, worldId: "another-world" }), []);
});
test("TS 源码与实际 JS 运行文件的提示冷却行为一致", async () => {
  for (const options of [{}, { storyProgress: 42 }, { hintUsed: 42 }, { turn: 43, storyProgress: 42 }, { turn: 44, hintUsed: 42 }]) {
    const f = fixture(options);
    assert.deepEqual(await readTsChoices(f.store, f.session), await readWugangChoices(f.store, f.session));
  }
});
test("已有回合计时后，场景名称变化不让闲聊回合反复清零", async () => {
  assert.equal((await choices({ turn: 24, entered: 24, trackedTurn: 24, storyProgress: 21, hintUsed: 21 })).length, 2);
});
test("历史模型误判的最新进展不能继续压住提示", async () => {
  assert.equal((await choices({ turn: 24, entered: 17, trackedTurn: 24, clockVersion: 1, storyProgress: 24, hintUsed: 21 })).length, 2);
});

test("合并兼容：地点标签不能压住已到期的当前剧情指路", async () => {
  const f = fixture();
  f.quest.objectives[1].hint[0].scene = "warehouse";
  const original = f.store.getPluginData;
  f.store.getPluginData = async (sid, plugin, ns) => ns === "stage"
    ? { value: { enteredTurn: 38, placeId: "backstage", name: "百乐门后台" } }
    : original(sid, plugin, ns);
  assert.equal((await readWugangChoices(f.store, f.session)).length, 2);
  assert.deepEqual(await readTsChoices(f.store, f.session), await readWugangChoices(f.store, f.session));
});
