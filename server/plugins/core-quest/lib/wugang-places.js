/**
 * 临州地图的**服务端**真相源（P0 整改）。
 *
 * 背景：整改前，地点与解锁条件只写在 `web-dist/linzhou-map/places.js` 里，
 * 而且只用来给按钮加 `disabled`。服务端与插件完全不知道它们的存在，所以玩家
 * 手打一句「我去西埠三号仓」即可绕过；叙事模型发 `scene.set` 时也没有任何
 * 校验（resolver 只做同场景去重）。
 *
 * 这里把「有哪些场景 / 别名 / 解锁前置 / 锁住时怎么解释」收敛成一份数据：
 *  - `core-quest` 用它计算本回合 `sceneGate`（known / allowed）；
 *  - `scene-stage/resolver` 用 `sceneGate` 做落库前硬校验。
 *
 * 前端 `places.js` 是它的 UI 镜像（前端只能读 plugin-data，读不到这里）。
 * P0 阶段不再引入世界数据通道，先把权威搬回服务端；后续可平滑迁移到
 * `data/places.yaml`，届时只需替换本文件的导出。
 */

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   aliases: readonly string[],
 *   unlockAfter: readonly string[],
 *   npcs: readonly string[],
 *   lockedHint?: string,
 * }} PlaceScene
 */

/** @type {readonly PlaceScene[]} */
export const placeScenes = [
  {
    id: "editorial",
    name: "值夜编辑室",
    aliases: ["临州晚报", "报馆", "排字房", "排字间", "编辑室", "值夜编辑室"],
    unlockAfter: [],
    npcs: [],
  },
  {
    id: "backstage",
    name: "百乐门后台",
    aliases: ["百乐门后台", "百乐门侧门", "后台化妆间", "后台"],
    unlockAfter: [],
    npcs: ["npc-shen-man"],
  },
  {
    id: "dance-floor",
    name: "百乐门舞厅",
    aliases: ["百乐门舞厅", "百乐门正厅", "乐池", "舞厅", "百乐门"],
    unlockAfter: [],
    npcs: [],
  },
  {
    id: "police-desk",
    name: "巡捕房",
    aliases: ["巡捕房", "探长办公室", "探长室", "报失登记处"],
    unlockAfter: ["follow-first-lead"],
    npcs: ["npc-gu-xingzhou"],
    lockedHint: "还没有定下先查哪条线索，贸然去巡捕房说不清来意。",
  },
  {
    id: "ferry",
    name: "西埠渡口",
    // "西埠" 单独出现时按渡口处理（与前端 places.js 的 matchLocation 一致）。
    aliases: ["西埠渡口", "西埠码头", "西埠栈桥", "西埠渡船", "渡口", "西埠"],
    unlockAfter: ["learn-warehouse-number"],
    npcs: ["npc-a-gui"],
    lockedHint: "还不知道票边三角孔指的是哪个仓，去了西埠也无从问起。",
  },
  {
    id: "warehouse",
    name: "西埠三号仓",
    aliases: ["西埠三号仓", "三号仓", "3号仓", "第三仓"],
    unlockAfter: ["learn-warehouse-number"],
    npcs: [],
    lockedHint: "还不知道票边三角孔指的是哪个仓，找不到要去的仓门。",
  },
  {
    id: "repair-shed",
    name: "江边修船棚",
    aliases: ["江边修船棚", "修船棚", "修船铺"],
    unlockAfter: ["find-missing-clerk"],
    npcs: ["npc-zhou-yansheng"],
    lockedHint: "还没有人亲眼见周砚生往江边走，无从找起。",
  },
];

const NORMALIZE = /[\s·・,，。、:：;；!！?？"'“”‘’()（）【】\[\]]/gu;

/** @param {unknown} text */
export function normalizeSceneText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(NORMALIZE, "")
    .toLowerCase();
}

/**
 * 把建存档时导入的 `core-quest/places` 记录整理成地点表。
 * 返回 null 表示"没有可用的导入数据"——旧存档没有这份数据，调用方应回退到
 * 下面的 `placeScenes` 常量（同一份内容的副本）。
 *
 * @param {readonly unknown[]} rows `store.listPluginData("places")` 的结果
 * @returns {PlaceScene[] | null}
 */
export function normalizePlaceRecords(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const table = [];
  for (const row of rows) {
    const value = /** @type {any} */ (row)?.value ?? row;
    if (!value || typeof value !== "object") continue;
    const id = typeof value.id === "string" ? value.id : "";
    const name = typeof value.name === "string" ? value.name : "";
    const aliases = (Array.isArray(value.aliases) ? value.aliases : []).filter(
      (alias) => typeof alias === "string" && alias,
    );
    if (!id || !name || aliases.length === 0) continue;
    table.push({
      id,
      name,
      aliases,
      unlockAfter: (Array.isArray(value.unlockAfter) ? value.unlockAfter : []).filter(
        (item) => typeof item === "string",
      ),
      npcs: (Array.isArray(value.npcs) ? value.npcs : []).filter(
        (item) => typeof item === "string",
      ),
      ...(typeof value.lockedHint === "string" ? { lockedHint: value.lockedHint } : {}),
    });
  }
  return table.length > 0 ? table : null;
}

/** @param {readonly PlaceScene[]} places */
function tableOf(places) {
  return Array.isArray(places) && places.length > 0 ? places : placeScenes;
}

/** @param {string} id @param {readonly PlaceScene[]} [places] */
export function sceneById(id, places) {
  return tableOf(places).find((scene) => scene.id === id) ?? null;
}

/**
 * 从一段自由文本里找出最长匹配的已知场景。
 * 最长匹配优先，避免「后台」抢走「百乐门后台」之外的更长别名。
 *
 * @param {unknown} text
 * @returns {PlaceScene | null}
 */
export function matchPlaceScene(text, places) {
  const wanted = normalizeSceneText(text);
  if (!wanted) return null;
  let best = null;
  let bestLength = 0;
  for (const scene of tableOf(places)) {
    for (const alias of scene.aliases) {
      const name = normalizeSceneText(alias);
      if (name.length > bestLength && wanted.includes(name)) {
        best = scene;
        bestLength = name.length;
      }
    }
  }
  return best;
}

/**
 * 本回合允许抵达的场景 id 列表。
 * 解锁条件只增不减（目标 done 单调），所以"当前所在场景"必然仍在 allowed 内，
 * 不需要额外读取 scene-stage 的状态（插件数据按插件隔离）。
 *
 * @param {ReadonlySet<string>} done
 */
export function allowedSceneIds(done, places) {
  return tableOf(places)
    .filter((scene) => scene.unlockAfter.every((id) => done.has(id)))
    .map((scene) => scene.id);
}

/**
 * 交给 narration 与 resolver 的场景闸门数据。
 *
 * @param {ReadonlySet<string>} done
 */
export function buildSceneGate(done, places) {
  return {
    known: tableOf(places).map((scene) => ({
      id: scene.id,
      names: [scene.name, ...scene.aliases],
      // 该场景的常驻 NPC。resolver 会把它写进 stage/current，
      // scene-stage/cast 据此避免让不在场的人在错误地点开口。
      npcs: [...scene.npcs],
    })),
    allowed: allowedSceneIds(done, places),
  };
}

/**
 * @param {PlaceScene} scene
 * @param {ReadonlySet<string>} done
 */
export function sceneAccess(scene, done) {
  const missing = scene.unlockAfter.filter((id) => !done.has(id));
  return missing.length
    ? { allowed: false, reason: scene.lockedHint ?? "还没有通往那里的线索。" }
    : { allowed: true, reason: "" };
}
