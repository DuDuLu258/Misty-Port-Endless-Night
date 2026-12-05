/**
 * 开局模型未配置时的 SSE 文案处理。
 *
 * 背景：首次在新机器上开局时，如果没有 API Key，内核返回的是
 * `Story runtime chat-mode-narrator failed; the action was not committed.`
 * 玩家看不出该去哪儿配置。真正的"开打之前预检"需要读到浏览器侧的
 * provider 配置（存在 IndexedDB 里，前端模块拿不到），所以这里做的是
 * 确定性的**失败信息本地化**：把不可执行的英文换成"去哪儿配置"。
 *
 * 纯函数 + 一个可变的小状态对象，便于离线回归。
 */

export const MODEL_NOT_CONFIGURED_CODE = "model_not_configured";

const MISSING_KEY_KINDS = new Set(["missing_key", "invalid_key"]);

/** 模型相关的失败种类（来自 runtime.failed 的 errorKind）。 */
export function isModelFailureKind(errorKind) {
  return typeof errorKind === "string" && MISSING_KEY_KINDS.has(errorKind);
}

/** @param {string | undefined} locale */
export function modelFailureMessage(locale) {
  return String(locale ?? "")
    .toLowerCase()
    .startsWith("zh")
    ? "模型还没配置好：请点右上角「游戏设置」→「服务商与模型」，填入 API Key 后重试。"
    : "No model is configured yet: open Game settings → Providers & models, add an API key, then retry.";
}

/**
 * 记录本轮是否发生过模型密钥类失败。
 * @param {{ modelUnconfigured: boolean }} state
 * @param {string} eventType
 * @param {Record<string, unknown>} payload
 */
export function trackModelFailure(state, eventType, payload) {
  if (eventType === "runtime.failed" && isModelFailureKind(payload?.errorKind)) {
    state.modelUnconfigured = true;
  }
}

/**
 * 未提交（committed === false）且本轮发生过模型密钥失败时，替换
 * execution.completed 的错误文案；原始信息保留在 detail 里。
 * @param {{ modelUnconfigured: boolean }} state
 * @param {string} eventType
 * @param {Record<string, unknown>} payload
 * @param {string | undefined} locale
 */
export function decorateCompletion(state, eventType, payload, locale) {
  if (
    eventType !== "execution.completed" ||
    payload?.committed !== false ||
    !state.modelUnconfigured
  ) {
    return payload;
  }
  return {
    ...payload,
    error: modelFailureMessage(locale),
    errorCode: MODEL_NOT_CONFIGURED_CODE,
    ...(typeof payload.error === "string" ? { detail: payload.error } : {}),
  };
}
