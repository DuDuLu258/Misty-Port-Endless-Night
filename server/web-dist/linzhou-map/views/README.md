# 场景视图接口（linzhou-map/views）

这一层存在的唯一目的：**将来接 3D 探索地图时，不需要动 `map.js`、状态轮询、工具栏、地点表和服务端。**

```
map.js（控制器，稳定）
  ├─ 轮询 scene-stage/stage/current 与 core-quest/quests/missing-clerk
  ├─ 选择视图：sceneViewKindFor(descriptor) → selectSceneView(kind)
  └─ 把玩家操作翻译成一条行动文本，提交到舞台输入框（submitAction）
        │
        ├─ views/field2d.js      现有 2.5D Canvas 走场景
        ├─ views/placeholder.js  未知视图的降级兜底
        └─ views/world3d.js      ← 将来新增，实现本契约即可
```

## 视图工厂契约

```js
createView({
  host,        // HTMLElement：挂载点
  sceneId,     // string
  descriptor,  // object|null：场景描述符（field-scenes.js，schema v2）
  assetUrl,    // string|null：2D 底图；3D 视图可忽略
  options: {
    name,          // 场景显示名
    onAction,      // (pointId, point) => void  玩家触发互动点
    isComplete,    // (objectiveId) => boolean  某目标是否完成
    actions: {
      openMap,        // () => void  打开临州地图
      focusDialogue,  // () => void  把焦点交回对白输入框
    },
  },
})
→ { destroy(), update?, getViewState?, setViewState?, resize? } | null
```

- 返回 `null` 表示"没有可渲染内容"，控制器保持舞台原样。
- 必须幂等：`destroy()` 之后再调用任何方法都不应抛错。
- 不要直接调用 `fetch`/提交模型回合——所有行动都必须经 `options.onAction` 或 `actions.*` 回到控制器，由控制器统一提交。这样服务端的意图判定、场景闸门、任务落账只有一条入口。
- 描述符是内容作者写的，**可能缺字段**；缺字段时降级而不是抛错。

## 可选方法（3D 视图建议实现）

| 方法 | 何时调用 | 用途 |
|---|---|---|
| `update(snapshot)` | 每次轮询拿到新状态 | 不重建视图地更新目标/在场信息 |
| `resize(w, h)` | 容器尺寸变化 | 重算相机/渲染尺寸 |
| `getViewState()` / `setViewState(state)` | 进出场景 | 恢复玩家位置/朝向（存在哪由控制器决定） |

## 场景描述符（schema v2）

2D 字段：`spawn`、`floor`、`obstacles`、`foreground`、`people`、`points`。

3D 预留字段（放在 `view` 块里）：

```js
view: {
  kind: "world3d",
  model: "scenes/backstage.glb",
  navmesh: "scenes/backstage.navmesh.json", // 可选
  spawn: [x, y, z],
  camera: { distance, yaw, pitch },          // 可选
  anchors: { "shen": [x, y, z] },            // 互动点 id → 世界坐标
  assetRoot: "assets3d/backstage/",          // 可选
  scale: 1,                                  // 可选
}
```

**渲染器无关的字段**：`points[]` 的 `id` / `label` / `action` / `requires` / `person`。2D 按 `point.at` 定位，3D 按 `view.anchors[point.id]` 定位，两者提交的是同一条行动文本，服务端判定完全一致。

校验函数：`validateSceneDescriptor(descriptor)` → 错误字符串数组（空数组即通过）。新增场景时建议在 `tools/p0-verify.mjs` 里补一条断言。

## 新增一个 3D 视图的步骤

1. 新建 `views/world3d.js`，实现上面的工厂契约。
2. 在 `map.js` 顶部注册：

   ```js
   import { createWorld3dView } from "./views/world3d.js";
   registerSceneView("world3d", createWorld3dView);
   ```

3. 给要 3D 化的场景在 `field-scenes.js` 加 `view: { kind: "world3d", ... }`。
4. 其余场景**不用改**——没写 `view.kind` 的场景继续用 `field2d`，可以逐场景灰度切换。
5. 若某个场景数据写错/渲染器崩溃，`placeholder` 会接管，玩家仍能打开地图或继续对白。

## 不要做的事

- 不要在这层读 `plugin-data` 或自己算任务状态——状态由控制器轮询后通过 `options` 传进来。
- 不要在视图里决定"能不能去某地"——那是服务端 `sceneGate` 的事。
- 不要让 3D 视图直接修改 `stage/current`——场景切换只由 `scene.set` → `resolver` 完成。
