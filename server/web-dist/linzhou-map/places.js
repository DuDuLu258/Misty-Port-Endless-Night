// 本文件由 tools/gen-places.mjs 从
// server/worlds/wugang-changye/data/places.yaml 生成，请勿手改。
// 修改地点：编辑 yaml → 运行 runtime\node.exe tools/gen-places.mjs

export const places = [
  {
    id: "newspaper",
    name: "临州晚报",
    x: 25,
    y: 31,
    hidden: false,
    scenes: [
      {
        id: "editorial",
        name: "值夜编辑室",
        art: "editorial.webp",
        aliases: [
          "临州晚报",
          "报馆",
          "排字房",
          "排字间",
          "编辑室",
          "值夜编辑室"
        ]
      }
    ]
  },
  {
    id: "ballroom",
    name: "百乐门",
    x: 33,
    y: 57,
    hidden: false,
    scenes: [
      {
        id: "backstage",
        name: "百乐门后台",
        art: "backstage.webp",
        aliases: [
          "百乐门后台",
          "百乐门侧门",
          "后台化妆间",
          "后台"
        ]
      },
      {
        id: "dance-floor",
        name: "百乐门舞厅",
        art: "dance-floor.webp",
        aliases: [
          "百乐门舞厅",
          "百乐门正厅",
          "乐池",
          "舞厅",
          "百乐门"
        ]
      }
    ]
  },
  {
    id: "police",
    name: "巡捕房",
    x: 51,
    y: 76,
    hidden: false,
    scenes: [
      {
        id: "police-desk",
        name: "巡捕房",
        art: "police-desk.webp",
        aliases: [
          "巡捕房",
          "探长办公室",
          "探长室",
          "报失登记处"
        ],
        requires: "follow-first-lead"
      }
    ]
  },
  {
    id: "wharf",
    name: "西埠",
    x: 74,
    y: 62,
    hidden: false,
    scenes: [
      {
        id: "ferry",
        name: "西埠渡口",
        art: "ferry.webp",
        aliases: [
          "西埠渡口",
          "西埠码头",
          "西埠栈桥",
          "西埠渡船",
          "渡口",
          "西埠"
        ],
        requires: "learn-warehouse-number"
      },
      {
        id: "warehouse",
        name: "西埠三号仓",
        art: "warehouse.webp",
        aliases: [
          "西埠三号仓",
          "三号仓",
          "3号仓",
          "第三仓"
        ],
        requires: "learn-warehouse-number"
      }
    ]
  },
  {
    id: "river",
    name: "江边",
    x: 82,
    y: 80,
    hidden: true,
    appearsAfter: "find-missing-clerk",
    scenes: [
      {
        id: "repair-shed",
        name: "江边修船棚",
        art: "repair-shed.webp",
        aliases: [
          "江边修船棚",
          "修船棚",
          "修船铺"
        ],
        requires: "find-missing-clerk"
      }
    ]
  }
];

/**
 * 一个场景现在是否可达（与服务端 unlockAfter 语义一致：全部完成才可达）。
 * @param {{ requires?: string, requiresAll?: string[] }} scene
 * @param {Set<string>} completed 已完成的任务目标 id
 */
export function sceneUnlocked(scene, completed) {
  if (scene.requiresAll) return scene.requiresAll.every((id) => completed.has(id));
  return !scene.requires || completed.has(scene.requires);
}

/**
 * 当前地图上应当出现的节点。
 * hidden 节点要等 appearsAfter 完成、或玩家已经在它里面时才出现。
 */
export function availablePlaces(completed, location) {
  const current = matchLocation(location);
  return places.filter(
    (place) =>
      !place.hidden ||
      (place.appearsAfter && completed.has(place.appearsAfter)) ||
      (current && place.scenes.some((scene) => scene.id === current.id)),
  );
}

/**
 * 把场景显示名匹配回场景记录（最长别名之外的旧行为保持一致）。
 * @param {string | null | undefined} location
 */
export function matchLocation(location) {
  if (!location) return null;
  const text = String(location).normalize("NFKC");
  const scenes = places.flatMap((place) => place.scenes);
  return (
    scenes.find((scene) =>
      scene.aliases.some((alias) => alias !== "西埠" && text.includes(alias)),
    ) ?? (text === "西埠" ? scenes.find((scene) => scene.id === "ferry") : null)
  );
}
