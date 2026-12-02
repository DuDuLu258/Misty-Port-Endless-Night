import { planTurnDetachment } from "@covel/runtime";
import { withRequestLlmOptions } from "../../../request-llm-context.js";
import {
  sessionApprovalScope,
  sessionIncarnationIdentity
} from "../session/session-guard.js";
import {
  enqueueEventFollowers
} from "./runtime-job-enqueue.js";
import { settleActivatedRun } from "./runtime-response.js";
import {
  runtimeJobIncarnation,
  parseActivatedRuntimeJobPayload,
  parseStagedRuntimeJobPayload,
  publishRuntimeJobStatusEvent,
  RuntimeJobNoLongerCurrentError
} from "./runtime-job-worker.js";
function createRuntimeJobExecutor(deps) {
  const { store, eventBus, registry } = deps;
  const createJobRunner = deps.createRunner;
  const admitJob = async (job, expected) => {
    const live = await store.getSession(job.sessionId);
    if (!live || live.status !== "active" || sessionIncarnationIdentity(live) !== expected.expectedSessionIncarnation || sessionApprovalScope(live, job.pluginId) !== expected.expectedApprovalScope) {
      throw new RuntimeJobNoLongerCurrentError();
    }
    registry.syncSessionActivations(job.sessionId, live.activePlugins);
    return registry.getActiveRuntimes(job.sessionId);
  };
  const executeActivatedJob = async (job, control, payload, requestServices, handoff) => {
    const activeRuntimes = await admitJob(job, payload);
    const target = activeRuntimes.find(
      (runtime) => runtime.name === job.runtimeId
    );
    if (!target || target.pluginId !== job.pluginId) {
      throw new RuntimeJobNoLongerCurrentError();
    }
    const runner = createJobRunner(
      job,
      requestServices,
      activeRuntimes,
      payload,
      payload.expectedApprovalScope
    );
    const followers = [];
    const completeInTx = async (tx, turnResult) => {
      const settlement = settleActivatedRun({
        activation: payload.activation,
        runtimeId: job.runtimeId,
        turnResult,
        ...payload.expectFollower ? { expectFollower: true } : {}
      });
      followers.push(
        ...await enqueueEventFollowers(tx, {
          sessionId: job.sessionId,
          activeRuntimes,
          followers: settlement.followers,
          sourceTurnId: turnResult.turnId,
          sourceRuntimeId: job.runtimeId,
          locale: payload.locale,
          ...payload.userSettings ? { userSettings: payload.userSettings } : {}
        })
      );
      const result = {
        turnId: turnResult.turnId,
        executionId: turnResult.executionContext.executionId,
        runtimeId: job.runtimeId,
        durationMs: turnResult.durationMs,
        runtimeResults: settlement.runtimeResults,
        ...followers.length > 0 ? {
          deferredJobs: followers.map(({ job: queued }) => ({
            jobId: queued.jobId,
            runtimeId: queued.runtimeId
          }))
        } : {}
      };
      if (settlement.failure)
        await control.failInTx(tx, { ...settlement.failure, result });
      else await control.completeInTx(tx, result);
    };
    const queuedRun = {
      executionSignal: control.signal,
      expectedSessionIncarnation: payload.expectedSessionIncarnation,
      // The job commits only under the plugin version it started with.
      ...target.version !== void 0 ? { expectedPluginVersion: target.version } : {},
      beforeExecute: control.assertCurrent,
      executionFinished: control.executionFinished,
      beforeCommit: control.beforeCommit,
      completeInTx,
      ...payload.userSettings ? { userSettings: payload.userSettings } : {}
    };
    const retrySeedResults = payload.retryFromTurnId ? (await store.queryTurnResults(job.sessionId, {
      turnId: payload.retryFromTurnId,
      limit: 1
    }))[0]?.runtimeResults : void 0;
    const commit = payload.activation === "manual" ? (await runner.runManualTurn({
      ...queuedRun,
      turnId: payload.turnId,
      runtimeId: job.runtimeId,
      detached: true,
      ...payload.input !== void 0 ? { payload: payload.input } : {},
      ...retrySeedResults ? {
        retrySeedResults,
        sourceTurnId: payload.retryFromTurnId
      } : {}
    })).commit : (await runner.runDeferredFollowerTurn({
      ...queuedRun,
      followerTurnId: payload.turnId,
      runtimeId: job.runtimeId,
      triggerEvent: payload.triggerEvent
    })).commit;
    if (!commit.committed) {
      throw new Error(commit.error ?? "runtime job proposals did not commit");
    }
    for (const queued of followers) {
      if (handoff)
        deps.credentials?.register(queued.credentialKey, requestServices);
      publishRuntimeJobStatusEvent(
        eventBus,
        queued.status,
        runtimeJobIncarnation(queued.job.payload) ?? ""
      );
    }
  };
  const executeRuntimeJob = (requestServices, handoff = false) => async (job, control) => {
    const activated = parseActivatedRuntimeJobPayload(job.payload);
    if (activated)
      return executeActivatedJob(
        job,
        control,
        activated,
        requestServices,
        handoff
      );
    const payload = parseStagedRuntimeJobPayload(job.payload);
    if (!payload || payload.descriptor.jobId !== job.jobId || payload.descriptor.pluginId !== job.pluginId || payload.descriptor.runtimeId !== job.runtimeId) {
      throw new Error("invalid detached runtime job payload");
    }
    const activeRuntimes = await admitJob(job, payload);
    const target = activeRuntimes.find(
      (runtime) => runtime.name === job.runtimeId
    );
    if (!target || target.pluginId !== job.pluginId || target.version !== payload.descriptor.pluginVersion || !planTurnDetachment(activeRuntimes).eligibleRuntimeIds.has(
      job.runtimeId
    )) {
      throw new RuntimeJobNoLongerCurrentError();
    }
    const runner = createJobRunner(
      job,
      requestServices,
      activeRuntimes,
      payload,
      payload.expectedApprovalScope
    );
    const backgroundTurnId = crypto.randomUUID();
    const outcome = await runner.runDetachedStage({
      descriptor: payload.descriptor,
      backgroundTurnId,
      expectedSessionIncarnation: payload.expectedSessionIncarnation,
      ...payload.userSettings ? { userSettings: payload.userSettings } : {},
      ...payload.modelOverride ? { modelOverride: payload.modelOverride } : {},
      ...payload.runtimeModelOverrides ? { runtimeModelOverrides: payload.runtimeModelOverrides } : {},
      completeInTx: async (tx, turnResult) => {
        const runtimeResult = turnResult.runtimeResults.find(
          (result) => result.runtimeId === job.runtimeId
        );
        if (runtimeResult?.status !== "success") {
          throw new Error(
            runtimeResult?.error ?? `detached runtime ended with ${runtimeResult?.status ?? "no result"}`
          );
        }
        const runtimeOutput = runtimeResult.output;
        if (runtimeOutput?.status === "failed" || typeof runtimeOutput?.error === "string" && runtimeOutput.error) {
          throw new Error(
            typeof runtimeOutput.error === "string" ? runtimeOutput.error : "detached runtime reported a failed business result"
          );
        }
        await control.completeInTx(tx, {
          turnId: turnResult.turnId,
          executionId: turnResult.executionContext.executionId,
          runtimeId: runtimeResult.runtimeId,
          durationMs: runtimeResult.durationMs,
          output: runtimeResult.output
        });
      },
      beforeCommit: control.beforeCommit,
      beforeExecute: control.assertCurrent,
      executionFinished: control.executionFinished,
      executionSignal: control.signal
    });
    if (!outcome.commit.committed) {
      throw new Error(
        outcome.commit.error ?? "detached runtime proposals did not commit"
      );
    }
  };
  return (requestServices, handoff) => {
    const execute = executeRuntimeJob(requestServices, handoff);
    return (job, control) => withRequestLlmOptions(
      requestServices.llmOptions,
      () => execute(job, control)
    );
  };
}
export {
  createRuntimeJobExecutor
};
