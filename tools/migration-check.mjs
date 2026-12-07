/**
 * 一次性验证：老存档（guidanceVersion 1）在下次行动时会被迁移到 v3，
 * 并且新的 hint 带上了 scene 标签（提示按场景过滤的前提）。
 *
 * 做法：新建临时存档 → 把它的 quests 覆写成 v1 形态 → 发一句话触发迁移
 *       → 读回 quests 断言已升级 → 删除临时存档。
 *
 * 运行：$env:WG_TEST_KEY='<key>'; runtime\node.exe tools\_migration-check.mjs
 */

const BASE = process.env.WG_BASE ?? "http://127.0.0.1:17836";
const KEY = process.env.WG_TEST_KEY;
const PROVIDER = process.env.WG_PROVIDER ?? "deepseek";
const WORLD = "wugang-changye";
const PLUGINS = [
  "pregame", "world-init", "char-creator", "chat-mode-narrator", "scene-stage",
  "guide", "character-blueprint", "living-world-rules", "branch-reply", "world-ir",
  "core-quest", "inventory", "wugang-memory", "wugang-offline",
];

if (!KEY) {
  console.error("缺少 WG_TEST_KEY");
  process.exit(2);
}

let cookie = "";
const baseHeaders = () => ({
  "content-type": "application/json",
  "x-provider-keys": Buffer.from(JSON.stringify({ [PROVIDER]: KEY })).toString("base64"),
  ...(cookie ? { cookie } : {}),
});

async function http(path, init = {}) {
  const response = await fetch(BASE + path, { ...init, headers: baseHeaders() });
  const text = await response.text();
  for (const raw of response.headers.getSetCookie?.() ?? []) {
    const pair = raw.split(";")[0];
    if (pair.startsWith("covel_wugang_player=")) cookie = pair;
  }
  return { status: response.status, text };
}

const json = async (path, init) => {
  const { status, text } = await http(path, init);
  if (status < 200 || status >= 300) throw new Error(`${path} → ${status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
};

const action = (sessionId, type, content) =>
  http("/api/actions", {
    method: "POST",
    body: JSON.stringify({
      type,
      sessionId,
      requestId: crypto.randomUUID(),
      payload: content === undefined ? {} : { content },
    }),
  });

let sessionId = "";
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) console.log(`  ok  ${name}`);
  else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
  }
};

try {
  const created = await json("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ worldId: WORLD, locale: "zh-CN", plugins: PLUGINS }),
  });
  sessionId = created.id;
  console.log("临时存档:", sessionId);

  await action(sessionId, "start_session");
  console.log("开场完成");

  // 覆写成 v1 形态：guidanceVersion 1、hint 不带 scene
  const v1Quest = {
    id: "missing-clerk",
    name: "寻找周砚生",
    description: "临州港的理货员两天前寄来旧船票，昨晚没有交班。循票找到他的最后一站。",
    status: "active",
    guidanceVersion: 1,
    giver: "临州晚报",
    objectives: [
      { id: "show-ferry-ticket", text: "把旧船票出示给沈曼", done: true, completedTurn: 1,
        hint: [{ text: "我拿出周砚生寄来的旧船票，找沈曼给她看看。" }] },
      { id: "learn-warehouse-number", text: "查明票边三角孔所指的仓号", done: false,
        hintAfter: ["show-ferry-ticket"],
        hint: [{ text: "我请沈曼仔细看看船票边的小孔，问这个记号指向哪里。" }] },
    ],
  };
  const put = await http(
    `/api/sessions/${sessionId}/plugin-data/core-quest/quests/missing-clerk`,
    { method: "PUT", body: JSON.stringify({ value: v1Quest }) },
  );
  check("已把任务数据覆写成 v1 形态", put.status >= 200 && put.status < 300, `${put.status}`);

  // 触发一次行动：actions 路由会在回合前调用 prepareWugangGuidance
  await action(sessionId, "send_message", "嗯。");
  console.log("行动完成（迁移应已发生）");

  const migrated = await json(`/api/sessions/${sessionId}/plugin-data/core-quest/quests/missing-clerk`);
  const quest = migrated.value;
  check("迁移后 guidanceVersion 升到 3", quest.guidanceVersion === 3, JSON.stringify(quest.guidanceVersion));
  const hints = (quest.objectives ?? []).flatMap((o) => o.hint ?? []);
  check(
    "迁移后的 hint 带上了 scene 标签",
    hints.some((hint) => typeof hint.scene === "string"),
    JSON.stringify(hints),
  );
  const showDone = quest.objectives.find((o) => o.id === "show-ferry-ticket")?.done;
  check("迁移保留已完成的进度", showDone === true, JSON.stringify(showDone));
} catch (error) {
  failed += 1;
  console.error("运行失败:", error.message);
} finally {
  if (sessionId) {
    const deleted = await http(`/api/sessions/${sessionId}`, { method: "DELETE" });
    console.log(`清理临时存档 → ${deleted.status}`);
  }
  console.log(`\n${failed === 0 ? "迁移验证通过" : "迁移验证失败"}（${failed} 项失败）`);
  process.exit(failed === 0 ? 0 : 1);
}
