import {
  assertJsonValue,
  DEFAULT_LOCALE,
  getRuntimeSpec
} from "@covel/shared";
import { createRuntimeJob } from "./jobs.js";
import {
  makeRuntimeJobStatusRecord
} from "./runtime-job-worker.js";
import {
  sessionApprovalScope,
  sessionIncarnationIdentity
} from "../session/session-guard.js";
async function enqueueDeferredRuntimeJobs(tx, args) {
  const queued = [];
  for (const descriptor of args.descriptors) {
    const target = args.activeRuntimes.find(
      (runtime) => runtime.name === descriptor.runtimeId
    );
    if (!target || target.pluginId !== descriptor.pluginId) {
      if (args.skipInactive) continue;
      throw new Error(
        `detached runtime ${descriptor.runtimeId} left the active graph before enqueue`
      );
    }
    const policy = getRuntimeSpec(target).turnCompletionPolicy;
    const jobPayload = {
      schemaVersion: 1,
      descriptor,
      expectedSessionIncarnation: sessionIncarnationIdentity(args.session),
      expectedApprovalScope: sessionApprovalScope(
        args.session,
        descriptor.pluginId
      ),
      locale: args.locale,
      ...args.modelOverride ? { modelOverride: args.modelOverride } : {},
      ...args.session.runtimeModelOverrides ? { runtimeModelOverrides: args.session.runtimeModelOverrides } : {},
      ...args.userSettings ? { userSettings: args.userSettings } : {}
    };
    assertJsonValue(jobPayload, `detached runtime job ${descriptor.jobId}`);
    const job = await createRuntimeJob(tx, {
      jobId: descriptor.jobId,
      sessionId: args.sessionId,
      pluginId: descriptor.pluginId,
      runtimeId: descriptor.runtimeId,
      origin: {
        activation: "stage",
        sourceTurnId: descriptor.sourceTurnId,
        sourceExecutionId: descriptor.sourceExecutionId,
        sourceRuntimeId: descriptor.runtimeId
      },
      payload: jobPayload,
      // The job record names the barrier it holds.
      ...policy.settle ? {
        settle: "before-next-execution",
        maxSettleWaitMs: policy.maxSettleWaitMs
      } : {},
      ...policy.maxQueueMs !== void 0 ? { maxQueueMs: policy.maxQueueMs } : {},
      ...policy.maxExecutionMs !== void 0 ? { maxExecutionMs: policy.maxExecutionMs } : {}
    });
    const status = makeRuntimeJobStatusRecord(job, 0);
    if (!await tx.appendJobStatus(status)) {
      throw new Error(
        `could not append queued status for detached runtime job ${job.jobId}`
      );
    }
    queued.push({ job, status });
    args.registerCredentials?.(
      {
        jobId: job.jobId,
        sessionId: args.sessionId,
        expectedSessionIncarnation: jobPayload.expectedSessionIncarnation
      },
      policy.maxQueueMs
    );
  }
  return queued;
}
async function enqueueActivatedRuntimeJob(tx, args) {
  const jobId = args.jobId ?? crypto.randomUUID();
  const jobPayload = {
    schemaVersion: 1,
    activation: args.activation,
    turnId: args.turnId ?? crypto.randomUUID(),
    expectedSessionIncarnation: sessionIncarnationIdentity(args.session),
    expectedApprovalScope: sessionApprovalScope(args.session, args.pluginId),
    locale: args.locale ?? DEFAULT_LOCALE,
    ...args.session.runtimeModelOverrides ? { runtimeModelOverrides: args.session.runtimeModelOverrides } : {},
    ...args.userSettings ? { userSettings: args.userSettings } : {},
    ...args.input !== void 0 ? { input: args.input } : {},
    ...args.retryFromTurnId ? { retryFromTurnId: args.retryFromTurnId } : {},
    ...args.triggerEvent ? { triggerEvent: args.triggerEvent } : {},
    ...args.expectFollower ? { expectFollower: true } : {}
  };
  assertJsonValue(jobPayload, `${args.activation} runtime job ${jobId}`);
  const job = await createRuntimeJob(tx, {
    jobId,
    sessionId: args.sessionId,
    pluginId: args.pluginId,
    runtimeId: args.runtimeId,
    origin: {
      activation: args.activation,
      sourceTurnId: args.sourceTurnId,
      ...args.sourceRuntimeId ? { sourceRuntimeId: args.sourceRuntimeId } : {}
    },
    payload: jobPayload
  });
  const status = makeRuntimeJobStatusRecord(job, 0);
  if (!await tx.appendJobStatus(status)) {
    throw new Error(`could not append queued status for runtime job ${jobId}`);
  }
  return {
    job,
    status,
    credentialKey: {
      jobId,
      sessionId: args.sessionId,
      expectedSessionIncarnation: jobPayload.expectedSessionIncarnation
    }
  };
}
async function enqueueEventFollowers(tx, args) {
  if (args.followers.length === 0) return [];
  const session = await tx.getSession(args.sessionId);
  if (!session) throw new Error(`Session not found: ${args.sessionId}`);
  const queued = [];
  for (const follower of args.followers) {
    if (!args.activeRuntimes.some(
      (runtime) => runtime.name === follower.runtimeId && runtime.pluginId === follower.pluginId
    ))
      continue;
    queued.push(
      await enqueueActivatedRuntimeJob(tx, {
        sessionId: args.sessionId,
        session,
        pluginId: follower.pluginId,
        runtimeId: follower.runtimeId,
        activation: "event",
        sourceTurnId: args.sourceTurnId,
        ...args.sourceRuntimeId ? { sourceRuntimeId: args.sourceRuntimeId } : {},
        locale: args.locale,
        ...args.userSettings ? { userSettings: args.userSettings } : {},
        triggerEvent: follower.triggerEvent
      })
    );
  }
  return queued;
}
export {
  enqueueActivatedRuntimeJob,
  enqueueDeferredRuntimeJobs,
  enqueueEventFollowers
};
