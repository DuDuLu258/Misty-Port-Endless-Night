/**
 * 快捷选项的确定性整理（不依赖模型自觉）。
 *
 * 问题：`generate-guide` 只保证"3–6 条、每条 ≤160 字"，不保证：
 *   1. 每条都是"动词短语"（可执行），而不是名词堆或空话；
 *   2. 有重复选项；
 *   3. 至少有一条真能推进主线（模型可能漏掉 availableHints）。
 *
 * 这里在工具执行阶段做一次确定性修复，顺序是：
 *   - 去掉重复（忽略空白与标点后比较）；
 *   - 给缺标签的选项补一个 kind（只影响 UI 标签，不影响文本）；
 *   - 把 `availableHints` 里没被覆盖的提示原样补进选项（这些文本能被
 *     core-quest 精确识别，点击一定推进对应目标）；
 *   - 仍然不足 3 条时，用通用但一定可发送的动作补齐。
 *
 * 纯函数、无外部依赖，便于离线回归。
 */

/** 忽略空白与标点后的比较键。 */
export function promptKey(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/[\s，。！？…、,.;；:：'"“”‘’（）()【】[\]]/gu, "")
    .toLowerCase();
}

/**
 * 只影响展示标签的动作类型推断。
 * @param {string} text
 * @returns {"observe" | "ask" | "act" | "social"}
 */
export function inferPromptKind(text) {
  const value = String(text ?? "");
  if (/[？?]\s*$/.test(value) || /(追问|询问|打听|问他|问她|问一下)/.test(value))
    return "ask";
  if (/(前往|动身|赶到|走到|走进|离开|去一?趟|过去)/.test(value)) return "act";
  if (/(请|商量|劝|求|告诉|出示|递给|交给|跟他|跟她|和他|和她)/.test(value))
    return "social";
  return "observe";
}

const FALLBACK_PROMPTS = ["先观察一下四周的动静。", "把刚才听到的话再追问一句。"];

/**
 * @param {ReadonlyArray<{ text: string, kind?: string }>} prompts 模型给出的选项
 * @param {{ availableHints?: ReadonlyArray<{ text?: string }> } | null} [caseTurn]
 *   core-quest 的 `investigation-intent@1`（含本轮可用的提示）
 * @returns {Array<{ text: string, kind: string }>}
 */
export function repairGuidePrompts(prompts, caseTurn) {
  const hints = (Array.isArray(caseTurn?.availableHints)
    ? caseTurn.availableHints
    : []
  )
    .map((hint) => (typeof hint?.text === "string" ? hint.text.trim() : ""))
    .filter(Boolean);

  const seen = new Set();
  const result = [];
  const push = (text) => {
    const key = promptKey(text);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    result.push({ text, kind: inferPromptKind(text) });
    return true;
  };

  // 1) 模型选项：去重 + 保留模型原本的 kind。
  for (const prompt of prompts ?? []) {
    const text = typeof prompt?.text === "string" ? prompt.text.trim() : "";
    if (!text) continue;
    const key = promptKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      text,
      kind:
        typeof prompt.kind === "string" && prompt.kind ? prompt.kind : inferPromptKind(text),
    });
  }

  // 2) 保证"至少一条能推进"：没被覆盖的提示原样补进来。
  for (const hint of hints) {
    if (result.length >= 6) break;
    const key = promptKey(hint);
    const covered = result.some((prompt) => {
      const existing = promptKey(prompt.text);
      return existing.includes(key) || key.includes(existing);
    });
    if (covered) continue;
    // 原样放入：core-quest 用 `hint.text === message` 精确匹配，改一个字都不行。
    const before = result.length;
    if (!push(hint)) continue;
    if (result.length > before) result[result.length - 1].kind = inferPromptKind(hint);
  }

  // 3) 仍然不足 3 条时补齐（schema 要求至少 3 条）。
  for (const text of FALLBACK_PROMPTS) {
    if (result.length >= 3) break;
    push(text);
  }

  return result.slice(0, 6);
}
