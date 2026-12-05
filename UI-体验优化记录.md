# UI / 交互体验优化记录

> 日期：2026-12-05　范围：`server/web-dist/linzhou-map`（地图与场景层）、`tools/ui-preview.mjs`（截图验证工具）
> 对应目标：「用户 UI 交互体验较差，看你发挥修改，要求给用户足够的调整空间，放在设置中」

---

## 1. 这一轮改了什么

### 1.1 新增「地图与操作设置」面板

舞台左上角工具栏新增 **设置** 按钮（次要按钮样式，不抢主操作）。面板内全部是即时生效的玩家可调项：

| 设置项 | 范围 | 默认 | 作用 |
|---|---|---|---|
| 界面字号 | 80%–140% | 100% | 工具栏、对话框整体缩放 |
| 互动点标签 | 80%–150% | 100% | 场景里人物/地点名字大小 |
| 行走速度 | 60%–160% | 100% | 点击地面/方向键移动快慢 |
| 显示当前目标 | 开/关 | 开 | 舞台左上角黄色目标条 |
| 显示操作提示 | 开/关 | 开 | 首次进入的那句提示 |
| 提示自动收起 | 开/关 | 开 | 12 秒后或行动后自动隐藏 |
| 场景画面填充 | 按比例居中 / 尽量填满 | 居中 | 屏幕大、画面偏小时切换 |
| 高亮可互动点 | 开/关 | 开 | 靠近时用亮色标记 |

- **默认值与改造前完全一致**——老玩家不会被改变观感，只有主动调整才变化。
- 一键「恢复默认」。
- 存在浏览器本地（`localStorage: wugang.map.settings.v1`），不污染存档、不影响其他玩家。

### 1.2 工具栏降噪

- 按钮改为「临州地图 / 玩法 / 设置」，行内不再直接铺长句提示。
- 操作提示改为**限时**：默认 12 秒后自动收起（可在设置里关掉这个行为）。
- 目标条改为**单行省略 + 悬浮显示全文**，不再因长目标把工具栏撑成两行。
- 三个按钮都补了 `title` 说明。

### 1.3 地图对话框可用性

- 地点标记增加状态区分：
  - **金色实心点 + 金框** = 当前位置
  - **亮色** = 有可前往的场景
  - **暗色** = 尚未发现（该地点下所有场景都还锁着）
- 场景按钮改为两行结构：`名称` + `当前位置 / 前往 / 锁定原因`。
- **锁定不再只说「待发现」**，而是给出具体原因，例如：
  ```
  ？？？
  需先：选择先查三号仓的底单或先问西埠的阿鬼
  ```
  原因来自任务目标文案（`requires` → objective.text），既不剧透地点名，又告诉玩家下一步该做什么。
- 新增图例：`亮色＝可前往 · 暗色＝尚未发现 · 金框＝当前位置`。

### 1.4 场景画面填充

- 「尽量填满」模式会收紧四周留白并把画面放大（`4.8rem 31% 0.45rem 0.45rem`），右侧对白栏保持可见。
- 默认仍是「按比例居中」。

---

## 2. 怎么验证的

新增 `tools/ui-preview.mjs`：不调用模型、不动玩家存档，直接渲染真实舞台并截图。

```powershell
# 1) 外部启动无头 Chrome（Node 直接 spawn Chrome 在部分环境会崩）
$prof = '玩家数据\tmp\chrome-profile-preview'
$p = Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' `
     -ArgumentList '--headless','--disable-gpu','--remote-debugging-port=9333',
     "--user-data-dir=$prof",'--window-size=1440,960','about:blank' -PassThru
$env:WG_CDP_PORT='9333'

# 2) 截图（会新建临时会话、写入 stage/quests、截完删除）
runtime\node.exe tools\ui-preview.mjs --scene backstage --out 玩家数据/tmp/ui-shots/stage.png
runtime\node.exe tools\ui-preview.mjs --click "设置" --out 玩家数据/tmp/ui-shots/settings.png
runtime\node.exe tools\ui-preview.mjs --clicks "临州地图,巡捕房" --out 玩家数据/tmp/ui-shots/map-locked.png
runtime\node.exe tools\ui-preview.mjs --preset fill --out 玩家数据/tmp/ui-shots/stage-fill.png

# 3) 收尾
Stop-Process $p
```

脚本能力：`--scene`（场景）、`--preset`（fill/large/minimal/slow 设置预设）、`--click/--clicks`（按文字点按钮）、`--probe`（打印工具栏与对话框 DOM）、`--eval-js`（执行自定义 JS）。

**注意**：为了看到舞台（而不是「开始冒险」遮罩），脚本会把自己刚建的临时会话 `phase` 置为 `playing`，并在结束时删除该会话。只改这一条临时记录。

本轮截图核对过的状态：正常舞台、设置面板、地图对话框（可前往/锁定）、画面填充模式。

---

## 3. 验证

- 离线回归 `tools/p0-verify.mjs`：**71 passed, 0 failed**（UI 改动不触及服务端契约）
- `map.js` 在 DOM shim 下可完整加载（设置读取、localStorage 缺失时回退默认）
- 浏览器实测截图见 `玩家数据/tmp/ui-shots/`（未入库）

---

## 4. 已知限制 / 下一步

| 项 | 说明 |
|---|---|
| 只能改自定义地图层 | 游戏主界面（React 预构建产物）不可改；服务商/模型/剧情提示仍在应用自带「游戏设置」里 |
| 设置不进存档 | 存在浏览器，换浏览器/清缓存会回默认（与项目现有模型设置的行为一致） |
| 待做 | 场景内「可互动点列表」键盘导航、地图方向键切换地点、手机端布局微调 |
