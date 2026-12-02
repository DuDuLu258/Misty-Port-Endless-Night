import { estimateTokens } from "@covel/context";
function buildTurnExecutorDeps(c) {
  const gateway = c.get("pluginGateway");
  const utils = c.get("pluginUtils");
  const getPluginSource = c.get("getPluginSource");
  const mediaStore = c.get("mediaStore");
  const contextBudget = c.get("turnContextBudget");
  const eventDirectory = c.get("eventDirectory");
  const hookPipeline = c.get("hookPipeline");
  const executionSignal = c.get("requestWork")?.signal;
  return {
    ...executionSignal ? { turnControl: { executionSignal } } : {},
    loadRuntime: c.get("loadRuntimeFn"),
    llm: c.get("llmAdapter"),
    ...hookPipeline ? { hookPipeline } : {},
    ...gateway ? { gateway } : {},
    ...c.get("pluginServices") ? { services: c.get("pluginServices") } : {},
    ...c.get("pluginExtensions") ? { extensions: c.get("pluginExtensions") } : {},
    ...utils ? { utils } : {},
    ...getPluginSource ? { getPluginSource } : {},
    ...mediaStore ? { mediaStore } : {},
    toolExecutor: c.get("toolExecutor"),
    resolveModel: c.get("resolveModel"),
    compactor: c.get("compactorRunner"),
    ...contextBudget ? { estimator: estimateTokens, contextBudget } : {},
    ...eventDirectory ? { eventDirectory } : {}
  };
}
function buildResumeTurnExecutorDeps(c, emitter, eventBus) {
  return {
    ...buildTurnExecutorDeps(c),
    store: c.get("store"),
    ...eventBus ? { eventBus } : {},
    emitter
  };
}
export {
  buildResumeTurnExecutorDeps,
  buildTurnExecutorDeps
};
