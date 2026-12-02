import { ActionRejectedError } from "./action-rejection.js";
async function prepareRuntimeRetry(store, sessionId, action, activeRuntimes) {
  const runtimeIds = action.type === "retry_runtime" ? [action.payload.runtimeId] : action.payload.runtimeIds;
  const requestedSource = action.payload.retryFromTurnId;
  const [source] = await store.queryTurnResults(
    sessionId,
    requestedSource ? { turnId: requestedSource, limit: 1 } : {
      origins: ["player"],
      commitStatus: "committed",
      newestFirst: true,
      limit: 1
    }
  );
  if (!source) {
    if (action.type === "retry_runtime" && !requestedSource)
      return { seedResults: [], sourceRuntimeIds: [] };
    throw new ActionRejectedError(
      "The retry source turn was not found in this session.",
      "retry_source_not_found"
    );
  }
  if (source.commitStatus !== "committed") {
    throw new ActionRejectedError(
      "The retry source turn has not committed. Recover the original action first.",
      "retry_source_not_committed"
    );
  }
  if (runtimeIds.some(
    (id) => !activeRuntimes.some((runtime) => runtime.name === id)
  )) {
    throw new ActionRejectedError(
      "A retry target is no longer active in this session.",
      "retry_target_not_active"
    );
  }
  const rows = await store.queryTurnResults(sessionId, {
    since: source.createdAt,
    commitStatus: "committed"
  });
  if (requestedSource && rows.slice(rows.findIndex((row) => row.id === source.id) + 1).some(
    (row) => row.turnId !== source.turnId && (row.origin === "player" || row.origin === "continuation")
  )) {
    throw new ActionRejectedError(
      "The story has advanced beyond this retry source. Refresh the task statuses before retrying.",
      "retry_source_stale"
    );
  }
  const sourceResults = Array.isArray(source.runtimeResults) ? source.runtimeResults : [];
  const results = new Map(
    sourceResults.map((result) => [result.runtimeId, result])
  );
  if (requestedSource && source.retryScope) {
    throw new ActionRejectedError(
      "Use the original source turn when retrying failed runtimes.",
      "retry_source_not_original"
    );
  }
  for (const row of rows) {
    const scope = row.retryScope;
    if (row.commitStatus !== "committed" || scope?.sourceTurnId !== source.turnId)
      continue;
    for (const result of Array.isArray(row.runtimeResults) ? row.runtimeResults : []) {
      if (scope.runtimeIds.includes(result.runtimeId) && results.has(result.runtimeId) && (result.status === "success" || result.status === "failed")) {
        results.set(result.runtimeId, result);
      }
    }
  }
  if (requestedSource && runtimeIds.some((id) => results.get(id)?.status !== "failed")) {
    throw new ActionRejectedError(
      "A retry target is no longer failed. Refresh the task statuses before retrying.",
      "retry_target_not_failed"
    );
  }
  return {
    sourceRuntimeIds: [...results.keys()],
    scope: {
      sourceTurnId: source.turnId,
      runtimeIds,
      sourceCommitted: true,
      sourceFailedRuntimeIds: [...results.values()].filter((result) => result.status === "failed").map((result) => result.runtimeId).sort()
    },
    seedResults: [...results.values()].filter(
      (result) => (result.status === "success" || result.status === "skipped" && result.output?.skip === true) && !runtimeIds.includes(result.runtimeId)
    )
  };
}
function settleRuntimeRetry(plan, results, committed) {
  const scope = plan?.scope;
  if (!scope?.sourceFailedRuntimeIds || !committed) return scope;
  const failed = new Set(scope.sourceFailedRuntimeIds);
  for (const result of results) {
    if (!scope.runtimeIds.includes(result.runtimeId) || !plan?.sourceRuntimeIds.includes(result.runtimeId))
      continue;
    if (result.status === "success") failed.delete(result.runtimeId);
    else if (result.status === "failed") failed.add(result.runtimeId);
  }
  return { ...scope, sourceFailedRuntimeIds: [...failed].sort() };
}
export {
  prepareRuntimeRetry,
  settleRuntimeRetry
};
