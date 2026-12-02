import {
  resolveRequestContextBudget
} from "@covel/runtime";
import {
  historyCompactV2,
  resolveI18nText,
  resolveLlmTokenLimits
} from "@covel/shared";
import {
  estimateTokens,
  maybeCompact
} from "@covel/context";
class CompactionFailureTracker {
  #counts = /* @__PURE__ */ new Map();
  /** Counts one more failure and returns the consecutive total. */
  record(sessionId) {
    const count = (this.#counts.get(sessionId) ?? 0) + 1;
    this.#counts.set(sessionId, count);
    return count;
  }
  reset(sessionId) {
    this.#counts.delete(sessionId);
  }
}
const COMPACTION_NOTICE_EVERY = 3;
const COMPACTION_NOTICE = {
  "en-US": "The story's memory could not be condensed for several turns, so the prompt keeps growing and may eventually fill the model's context. Check that the model for the fast slot works in Settings, or disable the plugin that condenses old turns in this session.",
  "zh-CN": "\u6545\u4E8B\u7684\u8BB0\u5FC6\u5DF2\u8FDE\u7EED\u591A\u4E2A\u56DE\u5408\u65E0\u6CD5\u538B\u7F29\uFF0C\u63D0\u793A\u8BCD\u4F1A\u8D8A\u6765\u8D8A\u957F\uFF0C\u6700\u7EC8\u53EF\u80FD\u5360\u6EE1\u6A21\u578B\u7684\u4E0A\u4E0B\u6587\u3002\u8BF7\u5728\u8BBE\u7F6E\u91CC\u68C0\u67E5\u201C\u5FEB\u901F\u201D\u69FD\u4F4D\u7684\u6A21\u578B\u662F\u5426\u53EF\u7528\uFF0C\u6216\u5728\u672C\u4F1A\u8BDD\u4E2D\u505C\u7528\u8D1F\u8D23\u538B\u7F29\u5386\u53F2\u7684\u63D2\u4EF6\u3002"
};
function createBootstrapCompactorRunner(params) {
  const { extensions, store, llmAdapter, failures } = params;
  return {
    async run(sessionId, systemPromptPreview, messages, locale, traceId, trace, signal) {
      const budget = resolveRequestContextBudget(
        createTurnContextBudget(params),
        llmAdapter,
        "fast"
      );
      const storyBudget = resolveRequestContextBudget(
        createTurnContextBudget(params),
        llmAdapter,
        "story"
      );
      let failure;
      const execution = extensions.createExecution({
        sessionId,
        onProviderError: ({ pluginId, providerId, error }) => {
          failure = {
            pluginId,
            providerId,
            reason: error instanceof Error ? error.message : String(error)
          };
        },
        ...trace ? {
          turnId: trace.turnId,
          emitter: {
            sessionId,
            turnId: trace.turnId,
            traceId,
            emit: (type, payload) => trace.emit(type, payload)
          }
        } : {},
        locale: locale ?? "zh-CN",
        signal: signal ?? new AbortController().signal,
        readPluginData: (pluginId, namespace) => store.listPluginData(sessionId, pluginId, namespace),
        gateway: {
          resolveSlot: () => null,
          generateObject: async () => {
            throw new Error(
              "Object generation is not available in history compaction"
            );
          },
          generateText: async (input) => {
            const response = await llmAdapter.generate({
              model: input.presetId ?? "fast",
              maxOutputTokens: budget.reservedForResponse,
              messages: [
                ...input.system ? [{ role: "system", content: input.system }] : [],
                ...input.messages ?? [],
                ...input.prompt ? [{ role: "user", content: input.prompt }] : []
              ],
              signal: input.signal
            });
            return {
              text: response.content ?? "",
              finishReason: response.finishReason ?? "stop",
              usage: response.usage ?? { inputTokens: 0, outputTokens: 0 }
            };
          }
        }
      });
      const reportFailure = async (found) => {
        const count = failures.record(sessionId);
        console.warn(
          `[compactor] history compaction failed for session ${sessionId} (${count} in a row): ${found.reason}`
        );
        if (!trace) return;
        await trace.emit("context.compaction.failed", {
          pluginId: found.pluginId,
          extensionId: found.providerId,
          reason: found.reason,
          consecutiveFailures: count
        });
        if (count % COMPACTION_NOTICE_EVERY !== 0) return;
        await trace.emit("job-status.updated", {
          sessionId,
          progressScopeId: trace.turnId,
          pluginId: found.pluginId,
          runtimeId: found.providerId ? `${found.pluginId}/${found.providerId}` : found.pluginId,
          jobId: `history-compaction:${trace.turnId}`,
          state: "failed",
          message: resolveI18nText(COMPACTION_NOTICE, locale ?? "zh-CN"),
          sequence: 1,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        });
      };
      let result;
      try {
        result = await maybeCompact(
          sessionId,
          systemPromptPreview,
          messages,
          {
            store,
            estimator: estimateTokens,
            compact: (input) => execution.run(historyCompactV2, input),
            inputWindow: budget.maxInputTokens - (budget.reservedForResponse ?? 0),
            contextWindow: Math.min(
              budget.maxInputTokens - (budget.reservedForResponse ?? 0),
              storyBudget.maxInputTokens - (storyBudget.reservedForResponse ?? 0)
            )
          },
          {
            ...locale ? { locale } : {},
            ...traceId ? { traceId } : {}
          }
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        await reportFailure({
          pluginId: failure?.pluginId ?? historyCompactV2.id,
          providerId: failure?.providerId ?? "",
          reason: error instanceof Error ? error.message : String(error)
        });
        return { compacted: false };
      }
      if (failure) await reportFailure(failure);
      else if (result.deferredReason)
        await reportFailure({
          pluginId: historyCompactV2.id,
          providerId: "",
          reason: result.deferredReason
        });
      else failures.reset(sessionId);
      return result;
    }
  };
}
function createTurnContextBudget(params) {
  const limits = resolveLlmTokenLimits({
    contextWindow: params.contextWindowOverride
  });
  return {
    maxInputTokens: limits.contextWindow,
    reservedForResponse: limits.maxOutputTokens,
    ...params.contextWindowOverride !== void 0 ? { contextWindowLimit: params.contextWindowOverride } : {}
  };
}
export {
  COMPACTION_NOTICE_EVERY,
  CompactionFailureTracker,
  createBootstrapCompactorRunner,
  createTurnContextBudget
};
