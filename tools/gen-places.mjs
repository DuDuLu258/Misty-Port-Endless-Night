/**
 * 从世界数据生成前端地图地点表。
 *
 * 数据源：server/worlds/wugang-changye/data/places.yaml（服务端权威）
 * 产物：  server/web-dist/linzhou-map/places.js
 *
 * 用法：
 *   runtime\node.exe tools/gen-places.mjs           # 重新生成
 *   runtime\node.exe tools/gen-places.mjs --check   # 只校验是否同步（不同步退出码 1）
 *
 * 这样「前端 places.js 是服务端常量表的镜像」就变成「前端由世界数据生成」，
 * 修改地点只需要改 yaml，再跑一次本脚本。
 */

import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const require = createRequire(resolve("server/package.json"));
const YAML = require("yaml");

const SOURCE = resolve("server/worlds/wugang-changye/data/places.yaml");
const TARGET = resolve("server/web-dist/linzhou-map/places.js");

const HEADER = `// 本文件由 tools/gen-places.mjs 从
// server/worlds/wugang-changye/data/places.yaml 生成，请勿手改。
// 修改地点：编辑 yaml → 运行 runtime\\node.exe tools/gen-places.mjs
`;

const records = YAML.parse(readFileSync(SOURCE, "utf8")) ?? [];
if (!Array.isArray(records) || records.length === 0) {
  console.error("places.yaml 没有可用记录");
  process.exit(1);
}

/** @type {Map<string, any>} */
const nodes = new Map();
for (const record of records) {
  if (!record || typeof record.id !== "string" || !record.mapNode) continue;
  const node = record.mapNode;
  if (typeof node.id !== "string" || typeof node.name !== "string") continue;
  if (!nodes.has(node.id)) {
    nodes.set(node.id, {
      id: node.id,
      name: node.name,
      x: Number(node.x ?? 0),
      y: Number(node.y ?? 0),
      hidden: node.hidden === true,
      appearsAfter: node.appearsAfter,
      scenes: [],
    });
  }
  const place = nodes.get(node.id);
  const unlockAfter = Array.isArray(record.unlockAfter) ? record.unlockAfter : [];
  const scene = {
    id: record.id,
    name: record.name,
    art: node.art,
    aliases: Array.isArray(record.aliases) ? record.aliases : [record.name],
  };
  if (unlockAfter.length === 1) scene.requires = unlockAfter[0];
  else if (unlockAfter.length > 1) scene.requiresAll = unlockAfter;
  place.scenes.push(scene);
}

const places = [...nodes.values()];
const literal = (value) => JSON.stringify(value, null, 2).replace(/"([A-Za-z_$][\w$]*)":/g, "$1:");

const output = `${HEADER}
export const places = ${literal(places)};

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
`;

if (process.argv.includes("--check")) {
  const current = readFileSync(TARGET, "utf8").replace(/\r\n/g, "\n");
  if (current === output) {
    console.log("places.js 与世界数据同步");
    process.exit(0);
  }
  console.error("places.js 与世界数据不同步，请运行 runtime\\node.exe tools/gen-places.mjs");
  process.exit(1);
}

writeFileSync(TARGET, output, "utf8");
console.log(`已生成 ${TARGET}（${places.length} 个地图节点 / ${records.length} 个场景）`);
