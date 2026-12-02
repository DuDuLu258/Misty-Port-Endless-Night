/**
 * `placeholder` 视图 —— 未知视图类型的降级兜底。
 *
 * 为什么需要它：内容作者可能给某个场景写了 `view.kind: "world3d"`，但这一版
 * 客户端还没实现 3D 渲染器。此时不应该白屏或抛错，而应该：
 *   1. 明确告诉玩家"这里暂时用不了当前视图"；
 *   2. 仍然保留「打开地图」「自由交谈」两个出口，玩法不中断。
 *
 * 这条降级路径本身也是 3D 接口的一部分：它保证"数据先到、渲染后到"可以安全
 * 分批上线。
 */

/**
 * @param {{
 *   host: HTMLElement,
 *   sceneId: string,
 *   descriptor: any,
 *   options: any,
 * }} args
 */
export function createPlaceholderView({ host, sceneId, descriptor, options }) {
  const wanted = descriptor?.view?.kind;
  const is3d = wanted === "world3d";

  const pane = document.createElement("section");
  pane.className = "wg-field wg-field-placeholder";
  pane.dataset.sceneId = sceneId;

  const card = document.createElement("div");
  card.className = "wg-placeholder-card";

  const title = document.createElement("h3");
  title.textContent = is3d ? "3D 探索场景（尚未启用）" : "此场景需要其他视图";

  const detail = document.createElement("p");
  detail.textContent = is3d
    ? `「${options?.name ?? sceneId}」已配置为 3D 场景，当前客户端还没有加载 3D 渲染器。你仍然可以从地图前往别处，或直接在对白里继续调查。`
    : `「${options?.name ?? sceneId}」声明的视图类型（${wanted ?? "未声明"}）在本客户端不可用。你仍然可以从地图前往别处，或直接在对白里继续调查。`;

  card.append(title, detail);

  const bar = document.createElement("div");
  bar.className = "wg-field-bar";
  const openMap = document.createElement("button");
  openMap.type = "button";
  openMap.textContent = "打开临州地图";
  openMap.addEventListener("click", () => options?.actions?.openMap?.());
  const talk = document.createElement("button");
  talk.type = "button";
  talk.textContent = "直接在对话栏继续";
  talk.addEventListener("click", () => options?.actions?.focusDialogue?.());
  const hint = document.createElement("output");
  hint.textContent = "该场景未启用 2D 走场景";
  bar.append(openMap, talk, hint);

  pane.append(card, bar);
  host.append(pane);

  return {
    kind: "placeholder",
    destroy() {
      pane.remove();
    },
  };
}
