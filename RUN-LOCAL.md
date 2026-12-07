# 从仓库本地运行（不依赖发行包）

> 结论：**可以。** 现在 `repo-misty` 是自包含的，双击根目录的 `Start-Repo.cmd` 即可。
> 本次整合分支以组员仓库 `b9d9fa3` 为基础，合入本地显示、提示计时和支线控制修复。下文的 `repo-misty` 指本机运行目录；全新 clone 仍需按第二节补齐被忽略的构建产物。

---

## 一、为什么不能"clone 下来直接跑"

仓库是**裁剪版**——只提交了 `server/`，根目录没有 `package.json`、没有 `packages/`、没有 `pnpm-workspace.yaml`。而 `server/package.json` 里的依赖写的是 `workspace:*`，指向根本不存在的本地包。

同时 `.gitignore` 排除了所有构建产物和二进制：

```
server/node_modules/     ← 依赖树
server/web-dist/assets/  ← 前端 React 构建产物
server/web-dist/fonts/   ← 字体
server/web-dist/visuals/ ← 立绘/背景
server/web-dist/*.webp   ← 场景图
runtime/                 ← Node 运行时
```

所以只 clone 的话，`node` 能装、`pnpm install` 会失败、前端是空壳。

## 二、补齐了什么（3 项）

从发行包里取了**同版本 v0.0.52 的构建产物**（不是项目代码），项目代码 100% 来自仓库：

| 补的东西 | 位置 | 大小 | 来源 |
|---|---|---|---|
| 依赖树 | `server/node_modules/` | 62 MB | 发行包（同为 v0.0.52 依赖） |
| Node 26.10.0 | `runtime/node.exe` | 100 MB | 发行包自带运行时 |
| 前端产物 + 场景图 | `server/web-dist/{assets,fonts,visuals,icon.png}`、`linzhou-map/*.webp` | ~6 MB | 发行包构建产物 |

> 这三项都命中 `.gitignore`，不会被提交，也不影响仓库本身。

## 三、启动

```bash
# 方式一：双击
Start-Repo.cmd

# 方式二：命令行
cd repo-misty
./runtime/node.exe start-server.mjs
```

看到 `WUGANG_READY http://127.0.0.1:17836/` 后，浏览器打开 **http://127.0.0.1:17836/**。

停止：关掉窗口，或在该窗口按 `Ctrl+C`。

## 四、第一次要配模型

服务启动只加载"内置默认配置"，**没有密钥**。第一次进场会失败在 setup 阶段。

1. 打开页面 → 首页「模型设置」
2. 填服务商（DeepSeek / Qwen 均可）、模型名、API 密钥
3. 点「测试连接」→ 通过后，在「叙事模型」里选中它
4. 回到首页「开始调查」

密钥写在 `玩家数据/keys.env`，也可手工编辑：

```
DEEPSEEK_API_KEY=sk-xxxxxxxx
```

改完在设置里点「重载配置」即可生效，不用重启服务。

## 五、数据在哪

```
repo-misty/玩家数据/
├── data/covel.db              存档、回合、Trace
├── data/wugang-profile.sqlite 跨会话承诺卡（记忆回廊读它）
├── data/wugang-offline.sqlite 离线事件与 lastSeen
├── config/llm.toml            模型槽位配置
├── config/keys.env            密钥
└── logs/                      运行日志
```

备份就是停服务后整目录复制。想从空白开始，停服务删掉 `玩家数据/data/*.db*`。

## 六、跑的是修复后的版本吗

已验证，是。启动后：

```bash
curl http://127.0.0.1:17836/api/plugins/scene-stage | grep -o '"optional":\[[^]]*\]'
# → "optional":["investigation-intent@1"]
```

`investigation-intent@1` 这个可选契约是 P0 整改才加的（`RUNTIME.md`），11 月 18 日的发行包里没有。另外 25 个插件全部 `hostState: loaded`。

**行为差异**（这就是为什么录屏必须用仓库版）：

| 场景 | 发行包（11/18） | 仓库版（12/02 后） |
|---|---|---|
| 点地图未解锁地点 | 直接跳过去给剧情 | 停在原地，剧情写"受阻" |
| 抵达地点 | 顺手把任务勾掉 | 只到，不推进 |
| 同一话题连问三次 | 逐字复读模板 | 每次给新细节或明确说"说过了" |
| 开场的四个引导按钮 | 全部失效 | 可执行 |

## 七、两个注意事项

**1. 前端是预构建包，改 React 界面需要完整仓库**
`server/web-dist/assets/` 是编译后的 bundle，源码不在这个仓库里。所以：
- 改 `linzhou-map/*.js|css`（地图、可行走场景）→ **直接生效**，刷新即可
- 改 React 页面、记忆回廊面板样式 → 需要上游完整仓库 + `pnpm` 重新构建，当前环境做不到

**2. `git pull` 之后前端产物不会跟着更新**
代码更新后如果动了 `web-dist` 相关，需要重新从构建源取产物；只改插件/世界数据则无影响。

## 八、和发行包的关系

现在两者完全独立：

- **仓库版**（`repo-misty/`）：当前开发版，含 P0 整改，用来开发、测试、录屏
- **发行包**（`发行包/雾港长夜(6)/`）：11/18 冻结的便携版，用来分发

录屏、评测、演示统一走仓库版。发行包可以不管，等结题前再重新构建一次即可。
