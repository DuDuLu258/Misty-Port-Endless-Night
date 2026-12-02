# 场景视图接口（实现者速查）

> **权威文档在项目根目录：[`接口文档.md`](../../../../接口文档.md)**（§2 前端渲染层接口）。
> 本文件只放实现 3D 视图时最常用的速查信息；两者冲突时以根目录文档为准。

## 最小实现

```js
// views/world3d.js
export function createWorld3dView({ host, sceneId, descriptor, options }) {
  const view = descriptor?.view;
  if (view?.kind !== "world3d" || !view.model) return null; // 没配置就别抢这个场景

  // 1. 在 host 里建 canvas / 渲染器
  // 2. 加载 view.model，按 view.spawn 放置玩家
  // 3. 把 view.anchors 渲染成可交互标记
  //    命中 → options.onAction(pointId, point)
  // 4. 返回生命周期对象

  return {
    destroy() { /* 释放 renderer / geometry / texture / 事件 */ },
    update(snapshot) { /* 可选：目标、在场信息变化 */ },
    resize(w, h) { /* 可选 */ },
  };
}
```

## 注册

```js
// map.js 顶部
import { createWorld3dView } from "./views/world3d.js";
registerSceneView("world3d", createWorld3dView);
```

## 场景配置

```js
// field-scenes.js
backstage: {
  // …2D 字段保留，3D 失败时可回落
  view: {
    kind: "world3d",
    model: "scenes/backstage.glb",
    spawn: [0, 0, 0],
    anchors: { shen: [1.2, 0, -2.4], exit: [4.8, 0, 1.1] },
  },
  points: [
    { id: "shen", label: "沈曼", action: "和沈曼交谈", at: [650, 630], person: true },
    { id: "exit", label: "侧门", action: "打开临州地图", at: [1413, 679] },
  ],
},
```

## 四条硬约束

1. 不要读 `plugin-data`、不要自己算任务状态——用 `options.isComplete`。
2. 不要 `fetch` / 不要提交回合——用 `options.onAction` 与 `options.actions`。
3. 不要改 `stage/current`——场景切换只由 `scene.set` → resolver 完成。
4. `destroy()` 必须幂等且释放全部资源；同一时刻只允许一个视图实例。

## 验收

```powershell
runtime\node.exe tools\p0-verify.mjs   # 含描述符校验、默认视图、未知视图降级
```

完整验收清单见根目录 [`3D探索地图-接口预留说明.md`](../../../../3D探索地图-接口预留说明.md) §5。
