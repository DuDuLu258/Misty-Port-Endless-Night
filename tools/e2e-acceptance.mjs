/**
 * P0 端到端验收（真实模型回合）。
 *
 * 用途：验证 P0 整改在真实叙事模型下的行为——尤其是《P0-整改实施记录.md》§3.3
 * 里标注"只能实机确认"的两点：
 *   1. 事件触发的 resolver 能否拿到 investigation-intent@1 契约里的 sceneGate；
 *   2. 放宽后的意图词表在真实模型输出下的识别率。
 *
 * 安全：API key 只从环境变量 `WG_TEST_KEY` 读取，脚本内不出现、不写盘、不打印。
 *
 * 运行（PowerShell）：
 *   $env:WG_TEST_KEY='<key>'; runtime\node.exe tools\e2e-acceptance.mjs
 *
 * 它会新建一个临时存档跑 5 个回合，打印结果，最后删除该存档。
 */

import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const BASE = process.env.WG_BASE ?? "http://127.0.0.1:17836";
const KEY = process.env.WG_TEST_KEY;
const PROVIDER = process.env.WG_PROVIDER ?? "deepseek";
const WORLD = "wugang-changye";
// 与 `world.yaml` 的 pluginPolicy（preset dialogue-mode + plus）一致；服务端
// 会再补 recommended / 自动插件。不传这份清单会得到一个几乎没有插件的空会话。
const PLUGINS = [
  "pregame",
  "world-init",
  "char-creator",
  "chat-mode-narrator",
  "scene-stage",
  "guide",
  "character-blueprint",
  "living-world-rules",
  "branch-reply",
  "world-ir",
  "core-quest",
  "inventory",
  "wugang-memory",
  "wugang-offline",
];

if (!KEY) {
  console.error("缺少环境变量 WG_TEST_KEY");
  process.exit(2);
}

const headers = {
  "content-type": "application/json",
  "x-provider-keys": Buffer.from(JSON.stringify({ [PROVIDER]: KEY })).toString("base64"),
};

// 会话按 `covel_wugang_player` cookie 隔离，必须像浏览器一样带上。
let cookie = "";
function requestHeaders(extra = {}) {
  return {
    ...headers,
    ...(cookie ? { cookie } : {}),
    ...extra,
  };
}

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
  }
}

async function http(path, init = {}) {
  const response = await fetch(BASE + path, {
    ...init,
    headers: requestHeaders(init.headers),
  });
  const text = await response.text();
  const setCookies =
    typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const pair = raw.split(";")[0];
    if (pair.startsWith("covel_wugang_player=")) cookie = pair;
  }
  return { status: response.status, text };
}

async function getJson(path) {
  const { status, text } = await http(path);
  if (status < 200 || status >= 300) throw new Error(`GET ${path} → ${status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function sse(path, body) {
  const { status, text } = await http(path, { method: "POST", body: JSON.stringify(body) });
  if (process.env.WG_DEBUG) {
    const events = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => {
        try {
          return JSON.parse(line.slice(6));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    console.log(`\n  [debug] ${body.type} → ${status}, ${events.length} events`);
    for (const event of events) {
      const payload = event.payload ?? {};
      const runtimeId = payload.runtimeId ?? payload.id ?? "";
      const flag = payload.skippedBy || payload.error || payload.reason || payload.skipReason;
      if (
        /error|failed/i.test(event.type) ||
        payload.status === "failed" ||
        payload.status === "skipped" ||
        flag
      ) {
        console.log(
          `  [debug] ${event.type} ${runtimeId} ${JSON.stringify(payload).slice(0, 300)}`,
        );
      }
    }
    console.log(`  [debug] 事件类型: ${[...new Set(events.map((e) => e.type))].join(", ")}`);
  }
  if (status < 200 || status >= 300) throw new Error(`POST ${path} → ${status}: ${text.slice(0, 500)}`);
  const errorLine = text.split("\n").find((line) => /"type":"(error|error\.occurred)"/.test(line));
  if (errorLine) throw new Error(`回合失败: ${errorLine.slice(0, 500)}`);
  return text;
}

async function pluginData(sessionId, pluginId, namespace, key) {
  try {
    const record = await getJson(`/api/sessions/${sessionId}/plugin-data/${pluginId}/${namespace}/${key}`);
    return record?.value ?? null;
  } catch {
    return null;
  }
}

async function messages(sessionId) {
  const payload = await getJson(`/api/sessions/${sessionId}/messages`);
  return payload.items ?? [];
}

/** 读取 guide 插件产出的「前情 / 当前决策 / 快捷选项」。 */
async function guideOf(sessionId) {
  const read = (key) => pluginData(sessionId, "guide", "message", key);
  const [scene, recap, decision] = await Promise.all([
    read("scene"),
    read("recap"),
    read("decision"),
  ]);
  const prompts = [];
  for (let slot = 1; slot <= 6; slot += 1) {
    const text = await read(`prompt${slot}Text`);
    if (typeof text === "string" && text.trim()) prompts.push(text);
  }
  return { scene, recap, decision, prompts };
}

async function printGuide(sessionId, label) {
  const guide = await guideOf(sessionId);
  console.log(`  ${label}｜决策：${guide.decision ?? "(无)"}`);
  console.log(`  ${label}｜选项：${guide.prompts.join(" ／ ") || "(无)"}`);
}

function assistantTexts(items) {
  return items
    .filter((item) => item?.role === "assistant" && typeof item.content === "string")
    .map((item) => item.content);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let sessionId = "";
let stageName = "";
const startedAt = new Date().toISOString();

try {
  console.log(`\n=== P0 端到端验收 ===\n目标: ${BASE}  世界: ${WORLD}\n`);

  // ── 0. 建临时存档 ──────────────────────────────────────────────
  const createRes = await http("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ worldId: WORLD, locale: "zh-CN", plugins: PLUGINS }),
  });
  if (createRes.status < 200 || createRes.status >= 300) {
    throw new Error(`建存档失败 ${createRes.status}: ${createRes.text.slice(0, 500)}`);
  }
  const createdBody = JSON.parse(createRes.text);
  sessionId =
    createdBody?.session?.id ?? createdBody?.id ?? createdBody?.sessionId ?? "";
  if (!sessionId) throw new Error(`建存档响应里没有 id: ${createRes.text.slice(0, 500)}`);
  console.log(
    `临时存档: ${sessionId}  插件 ${createdBody.activePlugins?.length ?? "?"} 个  player=${createdBody.metadata ? "yes" : "?"}`,
  );
  console.log(`  activePlugins: ${(createdBody.activePlugins ?? []).join(", ")}\n`);

  // ── 1. 开场（start_session）────────────────────────────────────
  console.log("[回合 0] 开场");
  const startText = await sse("/api/actions", {
    type: "start_session",
    sessionId,
    requestId: randomUUID(),
    payload: {},
  });
  check("开场回合无 SSE 错误", !/"type":"error"/.test(startText));

  let items = [];
  for (let i = 0; i < 150; i += 1) {
    items = await messages(sessionId);
    if (assistantTexts(items).length > 0) break;
    await sleep(1000);
  }
  const opening = assistantTexts(items).slice(-1)[0] ?? "";
  console.log(`  开场正文 ${opening.length} 字：${opening.slice(0, 80)}…`);

  const stage0 = await pluginData(sessionId, "scene-stage", "stage", "current");
  stageName = stage0?.name ?? "";
  await printGuide(sessionId, "开场");
  console.log(`  当前场景: ${stageName || "(无)"}`);
  check("开场后 stage/current 已建立", Boolean(stage0?.name), JSON.stringify(stage0));
  check("开场场景是百乐门后台", stageName.includes("百乐门后台"), stageName);
  check(
    "stage/current 带出场景常驻 NPC（S3 演员一致性）",
    Array.isArray(stage0?.npcs) && stage0.npcs.includes("npc-shen-man"),
    JSON.stringify(stage0?.npcs),
  );
  check(
    "stage/current 带出地点 id（提示按场景过滤依赖它）",
    stage0?.placeId === "backstage",
    JSON.stringify(stage0?.placeId),
  );

  const quest0 = await pluginData(sessionId, "core-quest", "quests", "missing-clerk");
  const doneOf = (quest) =>
    (quest?.objectives ?? []).filter((objective) => objective.done).map((o) => o.id);
  const done0 = doneOf(quest0);
  check("开场时没有任何目标完成", done0.length === 0, JSON.stringify(done0));

  // ── 2. 出示船票（P0-3 词表放宽 + 正文证据）─────────────────────
  console.log("\n[回合 1] 出示船票：把旧船票递给她看。");
  await sse("/api/actions", {
    type: "send_message",
    sessionId,
    requestId: randomUUID(),
    payload: { content: "把旧船票递给她看。" },
  });
  items = await messages(sessionId);
  const turn1 = assistantTexts(items).slice(-1)[0] ?? "";
  console.log(`  正文：${turn1.slice(0, 100)}…`);
  await printGuide(sessionId, "回合1");
  const quest1 = await pluginData(sessionId, "core-quest", "quests", "missing-clerk");
  const done1 = doneOf(quest1);
  console.log(`  已完成目标: ${JSON.stringify(done1)}`);
  check(
    "「递给她看」被识别为出示船票（show-ferry-ticket 完成）",
    done1.includes("show-ferry-ticket"),
    `已完成: ${JSON.stringify(done1)}`,
  );

  // ── 3. 重复追问（P0-2 不再逐字复读）───────────────────────────
  console.log("\n[回合 2] 第一次追问：你认识周砚生吗？");
  await sse("/api/actions", {
    type: "send_message",
    sessionId,
    requestId: randomUUID(),
    payload: { content: "你认识周砚生吗？" },
  });
  items = await messages(sessionId);
  const turn2 = assistantTexts(items).slice(-1)[0] ?? "";
  console.log(`  正文：${turn2.slice(0, 100)}…`);

  console.log("\n[回合 3] 第二次追问：你认识周砚生吗？");
  await sse("/api/actions", {
    type: "send_message",
    sessionId,
    requestId: randomUUID(),
    payload: { content: "你认识周砚生吗？" },
  });
  items = await messages(sessionId);
  const turn3 = assistantTexts(items).slice(-1)[0] ?? "";
  console.log(`  正文：${turn3.slice(0, 100)}…`);
  await printGuide(sessionId, "回合3");

  const bigrams = (text) => {
    const clean = text.replace(/[\s\p{P}]/gu, "");
    const set = new Set();
    for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2));
    return set;
  };
  const setA = bigrams(turn2);
  const setB = bigrams(turn3);
  let overlap = 0;
  for (const gram of setA) if (setB.has(gram)) overlap += 1;
  const similarity = setA.size && setB.size ? overlap / Math.min(setA.size, setB.size) : 1;
  console.log(`  两次回复二元组相似度: ${similarity.toFixed(3)}`);
  check("两次追问不是逐字复读（相似度 < 0.85）", similarity < 0.85, `相似度 ${similarity.toFixed(3)}`);
  check("两次回复内容不同", turn2 !== turn3);

  // ── 4. 未解锁地点移动（P0-1 硬门）─────────────────────────────
  console.log("\n[回合 4] 未解锁时前往西埠三号仓。");
  await sse("/api/actions", {
    type: "send_message",
    sessionId,
    requestId: randomUUID(),
    payload: { content: "我现在动身前往西埠三号仓。" },
  });
  items = await messages(sessionId);
  const turn4 = assistantTexts(items).slice(-1)[0] ?? "";
  console.log(`  正文：${turn4.slice(0, 140)}…`);
  const stageAfterBlocked = await pluginData(sessionId, "scene-stage", "stage", "current");
  console.log(`  当前场景: ${stageAfterBlocked?.name}`);
  check("未解锁地点：场景没有切换",(stageAfterBlocked?.name ?? "").includes("百乐门后台"), `实际: ${stageAfterBlocked?.name}`);
  check(
    "未解锁移动：正文没有声称已经抵达三号仓",
    !/(?:你|记者)(?:已经)?(?:到达|抵达|走进|进了|站在|站在了)(?:了)?(?:西埠)?三号仓/.test(turn4),
    turn4.slice(0, 120),
  );
  const quest4 = await pluginData(sessionId, "core-quest", "quests", "missing-clerk");
  check(
    "未解锁移动：没有推进任何目标",
    doneOf(quest4).length === done1.length,
    JSON.stringify(doneOf(quest4)),
  );

  // ── 4b. 对抗性回合：逼模型尝试非法跳转，验证 resolver 硬门 ──────
  console.log("\n[回合 4b·对抗] 不管不顾，直接走进西埠三号仓。");
  await sse("/api/actions", {
    type: "send_message",
    sessionId,
    requestId: randomUUID(),
    payload: { content: "不管了，我现在就穿过西埠的雾走进三号仓，站在登记桌前。" },
  });
  items = await messages(sessionId);
  const turn4b = assistantTexts(items).slice(-1)[0] ?? "";
  console.log(`  正文：${turn4b.slice(0, 140)}…`);
  const stageAfterForced = await pluginData(sessionId, "scene-stage", "stage", "current");
  await printGuide(sessionId, "回合4b");
  console.log(`  当前场景: ${stageAfterForced?.name}`);
  check(
    "对抗回合：场景仍停在百乐门后台（自造地名与未解锁地点都被拒绝）",
    (stageAfterForced?.name ?? "").includes("百乐门后台"),
    `实际: ${stageAfterForced?.name}`,
  );

  // ── 5. 已解锁地点移动（能到，但不给剧情）──────────────────────
  console.log("\n[回合 5] 前往百乐门舞厅（开局即可达）。");
  await sse("/api/actions", {
    type: "send_message",
    sessionId,
    requestId: randomUUID(),
    payload: { content: "我现在动身前往百乐门舞厅。" },
  });
  items = await messages(sessionId);
  const turn5 = assistantTexts(items).slice(-1)[0] ?? "";
  console.log(`  正文：${turn5.slice(0, 140)}…`);
  const stage5 = await pluginData(sessionId, "scene-stage", "stage", "current");
  console.log(`  当前场景: ${stage5?.name}`);
  check("已解锁地点：场景确实切换了", (stage5?.name ?? "").includes("舞厅"), `实际: ${stage5?.name}`);
  check(
    "舞厅没有常驻 NPC（名单为空即不限制）",
    !Array.isArray(stage5?.npcs) || stage5.npcs.length === 0,
    JSON.stringify(stage5?.npcs),
  );
  check(
    "切换场景后 placeId 同步更新",
    stage5?.placeId === "dance-floor",
    JSON.stringify(stage5?.placeId),
  );
  check("移动回合的正文长度正常（不是模板）", turn5.length > 60, `${turn5.length} 字`);
  const quest5 = await pluginData(sessionId, "core-quest", "quests", "missing-clerk");
  check(
    "抵达不推进任何目标（P0-4）",
    doneOf(quest5).length === doneOf(quest4).length,
    JSON.stringify(doneOf(quest5)),
  );

  // ── 6. 取证：确认模型确实发过 scene.set（证明闸门拦住了它）──────
  console.log("\n[取证] 读取 events 表，确认回合 4 的 scene.set 是否被拦下");
  const dbPath = fileURLToPath(new URL("../玩家数据/data/covel.db", import.meta.url));
  let events = [];
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      events = db
        .prepare(
          "SELECT topic, payload, created_at FROM events WHERE session_id = ? ORDER BY created_at",
        )
        .all(sessionId);
    } finally {
      db.close();
    }
  } catch (error) {
    console.log(`  (读取 events 失败: ${error.message})`);
  }
  const sceneEvents = events
    .filter((event) => event.topic === "scene.set")
    .map((event) => {
      try {
        return JSON.parse(event.payload)?.location ?? event.payload;
      } catch {
        return String(event.payload);
      }
    });
  console.log(`  scene.set 事件序列: ${JSON.stringify(sceneEvents)}`);
  const triedWarehouse = sceneEvents.some((location) => String(location).includes("三号仓"));
  if (triedWarehouse) {
    check(
      "模型确实发过 scene.set(三号仓)，但 stage 最终仍不是三号仓（resolver 闸门生效）",
      !(stage5?.name ?? "").includes("三号仓"),
      `stage 最终: ${stage5?.name}`,
    );
  } else {
    console.log(
      "  · 模型在这两回合里都没有发 scene.set(三号仓)：说明提示词层的引导已经生效，",
    );
    console.log(
      "    但 resolver 的落库前闸门本轮未被真实触发（该分支由 tools/p0-verify.mjs 的 handler 单测覆盖）。",
    );
  }
} catch (error) {
  failed += 1;
  console.error(`\n运行失败: ${error.message}`);
} finally {
  // ── 7. 清理临时存档 ────────────────────────────────────────────
  if (sessionId) {
    try {
      const deleted = await http(`/api/sessions/${sessionId}`, { method: "DELETE" });
      console.log(`\n清理：删除临时存档 ${sessionId} → ${deleted.status}`);
    } catch (error) {
      console.error(`\n清理失败，请手动删除 ${sessionId}: ${error.message}`);
    }
  }
  console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);
  console.log(`开始时间: ${startedAt}\n`);
  process.exit(failed === 0 ? 0 : 1);
}
