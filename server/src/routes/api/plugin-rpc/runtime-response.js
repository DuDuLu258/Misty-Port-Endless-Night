function deriveBackgroundJobCompletion(summary) {
  const failedResult = summary.runtimeResults.find(
    (result) => result.status === "failed"
  );
  if (failedResult) {
    return {
      status: "failed",
      error: failedResult.error ?? "runtime reported failure"
    };
  }
  if (!summary.commit.committed) {
    return { status: "failed", error: commitFailureMessage(summary.commit) };
  }
  return { status: "done" };
}
function commitFailureMessage(outcome) {
  if (outcome.failedProposalCount > 0) {
    return `${outcome.failedProposalCount} proposal(s) failed to commit`;
  }
  return "turn did not commit";
}
function deriveFollowerRuntimeJobResult(args) {
  const outputRecord = args.followerResult?.output ?? {};
  const executorReportedFailure = !args.followerResult || args.followerResult?.status === "failed" || Boolean(args.followerResult?.error) || // Only the handler envelope marks an intentional no-op. Framework gates
  // (dependency/setup/guard) must retain their failed-job signal.
  args.followerResult?.status === "skipped" && outputRecord.outcome !== "skipped";
  const handlerSaysFailed = outputRecord.status === "failed" || typeof outputRecord.error === "string" && outputRecord.error.length > 0;
  const isFailure = executorReportedFailure || handlerSaysFailed || !args.commit.committed;
  const error = args.followerResult?.error ?? (handlerSaysFailed && typeof outputRecord.error === "string" ? outputRecord.error : !args.commit.committed ? commitFailureMessage(args.commit) : !args.followerResult ? "deferred follower produced no result" : isFailure ? "runtime reported failure" : void 0);
  return {
    jobStatus: isFailure ? "failed" : "done",
    runtimeStatus: isFailure ? "failed" : args.followerResult?.status === "skipped" ? "skipped" : "success",
    durationMs: args.followerResult?.durationMs ?? args.turnDurationMs,
    ...error ? { error } : {},
    output: args.followerResult?.output ?? outputRecord
  };
}
const IN_COMMIT = {
  committed: true,
  failedProposalCount: 0,
  snapshotFailed: false
};
function summarizeRuntimeResults(results) {
  return results.map((result) => ({
    runtimeId: result.runtimeId,
    pluginId: result.pluginId,
    status: result.status,
    durationMs: result.durationMs,
    ...result.error ? { error: result.error } : {},
    output: result.output
  }));
}
function settleActivatedRun(args) {
  const runtimeResults = summarizeRuntimeResults(
    args.turnResult.runtimeResults
  );
  const deferred = args.turnResult.deferredFollowers ?? [];
  if (args.expectFollower) {
    if (deferred.length > 0) return { followers: deferred, runtimeResults };
    const failed = runtimeResults.find((result) => result.status === "failed");
    return {
      failure: failed ? {
        reason: "runtime-reported-failure",
        error: failed.error ?? "runtime reported failure"
      } : {
        reason: "follower-not-emitted",
        error: `runtime "${args.runtimeId}" completed without emitting a matching background follower event`
      },
      followers: [],
      runtimeResults
    };
  }
  const target = runtimeResults.find(
    (result) => result.runtimeId === args.runtimeId
  );
  const output = target?.output ?? {};
  const error = args.activation === "manual" ? deriveBackgroundJobCompletion({ runtimeResults, commit: IN_COMMIT }).error ?? // A handler can report its own failure in a successful result.
  (output.status === "failed" || typeof output.error === "string" && output.error ? typeof output.error === "string" && output.error ? output.error : "runtime reported failure" : void 0) : deriveFollowerRuntimeJobResult({
    followerResult: target,
    turnDurationMs: args.turnResult.durationMs,
    commit: IN_COMMIT
  }).error;
  return error ? {
    failure: { reason: "runtime-reported-failure", error },
    followers: [],
    runtimeResults
  } : { followers: deferred, runtimeResults };
}
export {
  commitFailureMessage,
  deriveBackgroundJobCompletion,
  deriveFollowerRuntimeJobResult,
  settleActivatedRun
};
