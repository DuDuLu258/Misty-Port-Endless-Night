/**
 * P0 整改：本守卫原本会**整段接管** chat 回合。
 *
 * 整改前的行为（问题所在）：
 *   - `core-quest` 把没有命中行动词表的回合判成 `mode: "chat"`；
 *   - 本守卫对 chat 回合返回 `skip: true`，主叙事器**完全不运行**，
 *     WORLD.md、角色档案、记忆、任务指令、当前场景一个都不进模型；
 *   - 含案情词时连小模型都不调，直接输出硬编码模板 + 3 句按回合号取模的
 *     澄清句（"……您的意思是？" / "这话我没听明白。您再说一遍？" / "您说的是哪一桩？"）；
 *   - 开场时 active-cast 为空，说话人还会退化成无名的「对方」。
 *   结果就是：剧情没推进时反复与同一个 NPC 交互，得到的是逐字复读。
 *
 * 为什么可以直接放行：
 *   "闲聊不能推进剧情"这个保护**不依赖换掉叙事器**——
 *   `core-quest` 已经用 `caseTurn.allowed` 把可推进的目标收窄到 0，
 *   `directive` 也明确写了"不得透露出授权的情报、不得提前预告下一条线索"，
 *   并在 chat 模式下追加了反重复条款。让主叙事器带着完整上下文、在收紧的
 *   权限内说话，才既安全又不穿帮。
 *
 * 保留此文件（而不是删掉 `guard` 声明）是为了改动可逆：需要恢复时把下面的
 * 返回值换回原来的分流逻辑即可。
 *
 * 注意：框架以 `guard(ctx).then(...)` 调用本函数，**必须返回 Promise**。
 * 写成同步函数会让整个 chat-mode-narrator runtime 直接失败
 * （`guard(...).then is not a function`），表现为每回合都没有正文。
 *
 * @type {import("@covel/plugin-handlers-utils").PluginFunctionHandler}
 */
export default async function guard() {
  return { skip: false };
}
