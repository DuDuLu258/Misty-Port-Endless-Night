export const places = [
  {
    id: "newspaper",
    name: "临州晚报",
    x: 25,
    y: 31,
    scenes: [
      {
        id: "editorial",
        name: "值夜编辑室",
        art: "editorial.webp",
        aliases: ["临州晚报", "报馆", "排字房", "排字间", "编辑室"],
      },
    ],
  },
  {
    id: "ballroom",
    name: "百乐门",
    x: 33,
    y: 57,
    scenes: [
      {
        id: "backstage",
        name: "百乐门后台",
        art: "backstage.webp",
        aliases: ["百乐门后台", "百乐门侧门", "后台化妆间"],
      },
      {
        id: "dance-floor",
        name: "百乐门舞厅",
        art: "dance-floor.webp",
        aliases: ["百乐门舞厅", "百乐门正厅", "百乐门前厅", "乐池", "舞厅"],
      },
    ],
  },
  {
    id: "wharf",
    name: "西埠",
    x: 74,
    y: 62,
    scenes: [
      {
        id: "ferry",
        name: "西埠渡口",
        art: "ferry.webp",
        aliases: ["西埠渡口", "西埠码头", "西埠栈桥", "西埠渡船", "西埠"],
        requires: "learn-warehouse-number",
      },
      {
        id: "warehouse",
        name: "西埠三号仓",
        aliases: ["三号仓", "3号仓", "第三仓"],
        requires: "learn-warehouse-number",
        art: "warehouse.webp",
      },
    ],
  },
  {
    id: "police",
    name: "巡捕房",
    x: 51,
    y: 76,
    scenes: [
      {
        id: "police-desk",
        name: "巡捕房",
        art: "police-desk.webp",
        aliases: ["巡捕房", "探长办公室", "探长室", "报失登记处"],
        // P0：与服务端 wugang-places.js 保持一致——先定下查哪条线索，才有由头去巡捕房。
        requires: "follow-first-lead",
      },
    ],
  },
];

const repairShed = {
  id: "river",
  name: "江边",
  x: 82,
  y: 80,
  scenes: [
    {
      id: "repair-shed",
      name: "江边修船棚",
      art: "repair-shed.webp",
      aliases: ["修船棚", "修船铺"],
      requires: "find-missing-clerk",
    },
  ],
};

export function availablePlaces(completed, location) {
  return completed.has("find-missing-clerk") ||
    matchLocation(location)?.id === "repair-shed"
    ? [...places, repairShed]
    : places;
}

export function matchLocation(location) {
  if (!location) return null;
  const text = location.normalize("NFKC");
  const scenes = [...places, repairShed].flatMap((place) => place.scenes);
  return (
    scenes.find((scene) =>
      scene.aliases.some((alias) => alias !== "西埠" && text.includes(alias)),
    ) ?? (text === "西埠" ? scenes.find((scene) => scene.id === "ferry") : null)
  );
}
