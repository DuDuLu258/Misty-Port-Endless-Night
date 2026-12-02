/**
 * 场景视图契约 —— 为将来的 3D 探索地图预留的接口层。
 *
 * ## 为什么要这一层
 *
 * 整改前，`map.js` 直接把 `mountField()` 写死在切换场景的代码里。这意味着
 * 一旦要做 3D 探索地图，就得同时改状态轮询、工具栏、地点表、场景绘制——四个
 * 地方各自耦合。把"渲染"抽成一个可替换的视图之后，加 3D 只需要**新增一个
 * 视图模块并注册**，其余代码不动。
 *
 * ## 分层
 *
 *   服务端（权威层，与表现无关，3D 不需要改）
 *     core-quest  → caseTurn.sceneGate（哪些场景可达、每场景常驻谁）
 *     scene-stage/resolver → stage/current（当前场景）
 *     意图层 wugang-intent → 行动/移动是否被允许
 *
 *   前端控制器（本目录的 map.js）
 *     轮询 state → 选择视图 → 把玩家操作翻译成一条行动文本提交
 *
 *   前端视图（可替换）
 *     field2d（现有 2.5D Canvas 走场景）
 *     world3d（将来新增）
 *     placeholder（未知视图的降级兜底）
 *
 * ## 视图工厂契约
 *
 *   createView({
 *     host,         // HTMLElement：挂载点（舞台视图容器）
 *     sceneId,      // string：场景 id
 *     descriptor,   // object|null：场景描述符（见 field-scenes.js / SCHEMA_VERSION）
 *     assetUrl,     // string|null：2D 底图地址；3D 视图可忽略
 *     options: {
 *       name,        // string：场景显示名
 *       onAction,    // (pointId, point) => void：玩家点了某个互动点
 *       isComplete,  // (objectiveId) => boolean：某个任务目标是否已完成
 *       actions,     // { openMap(), focusDialogue() }：控制器的通用动作
 *     },
 *   })
 *     → { destroy(): void, update?(snapshot): void } | null
 *
 * 返回 `null` 表示"这个场景我没有可渲染的内容"，控制器会保持舞台原样。
 * 视图必须容忍描述符缺字段——数据是内容作者写的，可能不完整。
 *
 * ## 3D 视图需要额外实现的可选方法
 *
 *   update(snapshot)          状态变化时被调用（不重建视图）
 *   getViewState() / setViewState(state)
 *                             位置/朝向的可选持久化（由控制器决定存哪）
 *   resize(width, height)     容器尺寸变化
 *
 * 这些方法在 2D 视图里可以不存在，控制器必须用 `?.` 调用。
 */

/** 未声明 `view.kind` 时的默认视图。 */
export const DEFAULT_SCENE_VIEW = "field2d";

/** 视图缺失或无法创建时的兜底。 */
export const FALLBACK_SCENE_VIEW = "placeholder";

/**
 * 场景描述符的结构版本。
 * v1：`field-scenes.js` 最初的 2.5D 布局（spawn/floor/obstacles/foreground/people/points）。
 * v2：增加可选的 `view` 块承载渲染器相关配置（含 3D 预留字段），2D 字段保持不变。
 *     带 v1 数据的场景在 v2 下仍然有效。
 */
export const SCENE_DESCRIPTOR_SCHEMA_VERSION = 2;

/** @type {Map<string, (args: any) => any>} */
const registry = new Map();

/**
 * 注册一个视图工厂。
 *
 * @param {string} kind 视图类型，如 `"field2d"`、`"world3d"`
 * @param {(args: any) => any} factory 见文件头的工厂契约
 */
export function registerSceneView(kind, factory) {
  if (typeof kind !== "string" || !kind) {
    throw new Error("registerSceneView: kind 必须是非空字符串");
  }
  if (typeof factory !== "function") {
    throw new Error(`registerSceneView: "${kind}" 的工厂必须是函数`);
  }
  registry.set(kind, factory);
}

/** 已注册的视图类型（调试/测试用）。 */
export function registeredSceneViewKinds() {
  return [...registry.keys()];
}

/** 仅测试用：清空注册表。 */
export function resetSceneViews() {
  registry.clear();
}

/**
 * 取描述符声明的视图类型；未声明时回落默认视图。
 *
 * @param {unknown} descriptor
 * @returns {string}
 */
export function sceneViewKindFor(descriptor) {
  const kind = descriptor?.view?.kind;
  return typeof kind === "string" && kind ? kind : DEFAULT_SCENE_VIEW;
}

/**
 * 选择视图工厂。未知类型回落到 `placeholder`，而不是抛错——
 * 内容作者写错一个 `view.kind` 不应该让整个舞台白屏。
 *
 * @param {string} kind
 * @returns {((args: any) => any) | null}
 */
export function selectSceneView(kind) {
  return registry.get(kind) ?? registry.get(FALLBACK_SCENE_VIEW) ?? null;
}

const isFinitePair = (value) =>
  Array.isArray(value) &&
  value.length >= 2 &&
  value.slice(0, 2).every((item) => typeof item === "number" && Number.isFinite(item));

const isFiniteTriple = (value) =>
  Array.isArray(value) &&
  value.length >= 3 &&
  value.slice(0, 3).every((item) => typeof item === "number" && Number.isFinite(item));

/**
 * 校验一个场景描述符，返回问题列表（空数组 = 通过）。
 *
 * 校验是**宽松**的：它只保证渲染器能拿到最小可用数据，不追求风格一致。
 * 2D 场景要求 `floor`（可行走多边形）；声明了 3D 视图的场景可以改用
 * `view.navmesh` + `view.spawn`。
 *
 * @param {unknown} descriptor
 * @returns {string[]}
 */
export function validateSceneDescriptor(descriptor) {
  /** @type {string[]} */
  const errors = [];
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
    return ["场景描述符必须是对象"];
  }
  const view = descriptor.view;
  const is3d = view?.kind === "world3d";

  if (is3d) {
    if (typeof view.model !== "string" || !view.model) {
      errors.push("world3d 场景需要 view.model（例如 scenes/backstage.glb）");
    }
    if (view.navmesh !== undefined && typeof view.navmesh !== "string") {
      errors.push("view.navmesh 必须是字符串路径");
    }
    if (view.spawn !== undefined && !isFiniteTriple(view.spawn)) {
      errors.push("view.spawn 必须是 [x, y, z] 数字数组");
    }
    if (view.camera !== undefined && typeof view.camera !== "object") {
      errors.push("view.camera 必须是对象");
    }
  } else {
    if (!Array.isArray(descriptor.floor) || descriptor.floor.length < 3) {
      errors.push("2D 场景需要 floor：至少 3 个点的可行走多边形");
    } else if (!descriptor.floor.every(isFinitePair)) {
      errors.push("floor 的每个点必须是 [x, y] 数字数组");
    }
  }

  if (descriptor.spawn !== undefined && !isFinitePair(descriptor.spawn)) {
    errors.push("spawn 必须是 [x, y] 数字数组");
  }
  if (descriptor.obstacles !== undefined && !Array.isArray(descriptor.obstacles)) {
    errors.push("obstacles 必须是数组");
  }
  if (!Array.isArray(descriptor.points)) {
    errors.push("场景需要 points 数组（互动点）");
  } else {
    for (const [index, point] of descriptor.points.entries()) {
      if (!point || typeof point !== "object") {
        errors.push(`points[${index}] 必须是对象`);
        continue;
      }
      if (typeof point.id !== "string" || !point.id) {
        errors.push(`points[${index}].id 必须是非空字符串`);
      }
      if (typeof point.label !== "string" || !point.label) {
        errors.push(`points[${index}].label 必须是非空字符串`);
      }
      if (typeof point.action !== "string" || !point.action) {
        errors.push(`points[${index}].action 必须是非空字符串`);
      }
      // 3D 场景用 anchors[pointId] 给出世界坐标；2D 用 at。
      if (is3d) {
        if (view.anchors !== undefined) {
          const anchor = view.anchors?.[point.id];
          if (anchor !== undefined && !isFiniteTriple(anchor)) {
            errors.push(`view.anchors["${point.id}"] 必须是 [x, y, z] 数字数组`);
          }
        }
      } else if (point.at !== undefined && !isFinitePair(point.at)) {
        errors.push(`points[${index}].at 必须是 [x, y] 数字数组`);
      }
    }
  }
  if (descriptor.people !== undefined && !Array.isArray(descriptor.people)) {
    errors.push("people 必须是数组");
  }
  return errors;
}

/**
 * 取某个场景的描述符；不存在返回 null。
 *
 * @param {Record<string, unknown>} scenes `field-scenes.js` 的 `fieldScenes`
 * @param {string} sceneId
 * @returns {any | null}
 */
export function sceneDescriptorOf(scenes, sceneId) {
  if (!scenes || typeof scenes !== "object") return null;
  const descriptor = scenes[sceneId];
  return descriptor && typeof descriptor === "object" ? descriptor : null;
}
