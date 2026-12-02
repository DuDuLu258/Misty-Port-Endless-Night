import { publicIncarnationTag } from "../session/session-guard.js";
import {
  withAbortableLock
} from "./settled-session-lock.js";
import { getRequestLlmOptions } from "../../../request-llm-context.js";
import { listRuntimeJobs } from "./jobs.js";
import {
  publishRuntimeJobStatusEvent,
  runtimeJobIncarnation
} from "./runtime-job-worker.js";
import {
  checkSessionOwner,
  sessionIncarnationIdentity
} from "../session/session-guard.js";
function requestJobServices(c) {
  const canRun = c.get("requestRuntimeJobReady");
  if (!c.get("requestLlmOverridden") || !canRun) return void 0;
  return {
    canRun,
    llmOptions: getRequestLlmOptions(),
    llm: c.get("llmAdapter"),
    gateway: c.get("pluginGateway"),
    compactor: c.get("compactorRunner")
  };
}
async function provideRequestJobCredentials(c, sessionId) {
  const services = requestJobServices(c);
  if (!services) return 0;
  const session = await c.get("store").getSession(sessionId);
  if (!session || checkSessionOwner(c, session)) return 0;
  const incarnation = sessionIncarnationIdentity(session);
  const queued = await listRuntimeJobs(c.get("store"), {
    sessionId,
    statuses: ["queued"]
  });
  let provided = 0;
  for (const job of queued) {
    if (runtimeJobIncarnation(job.payload) !== incarnation) continue;
    c.get("runtimeJobCredentials")?.register(
      {
        jobId: job.jobId,
        sessionId,
        expectedSessionIncarnation: incarnation
      },
      services,
      job.maxQueueMs
    );
    provided += 1;
  }
  return provided;
}
async function withSettledSessionLock(c, sessionId, fn, waitBudget, stopSignal) {
  const provideCredentials = async () => {
    await provideRequestJobCredentials(c, sessionId);
  };
  const recordSettleTrace = async (type, payload) => {
    await c.get("store").addTraceEvent({
      id: crypto.randomUUID(),
      sessionId,
      traceId: crypto.randomUUID(),
      turnId: "",
      type,
      payload,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    });
  };
  const hostSignal = c.get("requestWork")?.signal ?? c.req.raw.signal;
  await provideCredentials();
  const settled = c.get("settledSessionLock");
  if (!settled)
    return withAbortableLock(c.get("sessionLock"), sessionId, stopSignal, fn);
  return settled.withLock(
    sessionId,
    {
      waitBudget,
      signal: stopSignal ? AbortSignal.any([hostSignal, stopSignal]) : hostSignal,
      provideCredentials,
      onTimeout: (info) => recordSettleTrace("execution.settle-timeout", info),
      // A job no usable model can serve is not waited for; say why in the trace.
      onSkipped: (info) => recordSettleTrace("execution.settle-skipped", {
        ...info,
        reason: "not-runnable"
      })
    },
    fn
  );
}
async function withSettledExecutionLock(c, sessionId, fn, waitBudget, stopSignal) {
  return withSettledSessionLock(
    c,
    sessionId,
    async () => {
      const session = await c.get("store").getSession(sessionId);
      if (session)
        c.get("pluginRegistry")?.syncSessionActivations(
          sessionId,
          session.activePlugins
        );
      const snapshot = c.get("withPluginSnapshot");
      return snapshot ? snapshot(sessionId, fn) : fn();
    },
    waitBudget,
    stopSignal
  );
}
function announceQueuedRuntimeJobs(c, queued) {
  if (queued.length === 0) return;
  const services = requestJobServices(c);
  for (const { credentialKey, status, job } of queued) {
    if (services)
      c.get("runtimeJobCredentials")?.register(credentialKey, services);
    publishRuntimeJobStatusEvent(
      c.get("eventBus"),
      status,
      runtimeJobIncarnation(job.payload) ?? ""
    );
  }
  for (const sessionId of new Set(queued.map(({ job }) => job.sessionId)))
    c.get("runtimeJobWorker")?.wake(sessionId);
}
async function announceDeferredRuntimeJobs(c, queued, writeEvent) {
  await publishDeferredRuntimeJobs(
    { eventBus: c.get("eventBus"), worker: c.get("runtimeJobWorker") },
    queued,
    writeEvent
  );
}
async function publishDeferredRuntimeJobs(deps, queued, writeEvent) {
  const { eventBus } = deps;
  for (const { job, status } of queued) {
    const incarnation = runtimeJobIncarnation(job.payload);
    if (!incarnation) {
      eventBus?.rejectEmission(
        "Deferred job is missing its session incarnation"
      );
      continue;
    }
    if (eventBus) publishRuntimeJobStatusEvent(eventBus, status, incarnation);
    const payload = {
      runtimeId: job.runtimeId,
      pluginId: job.pluginId,
      jobId: job.jobId,
      sourceTurnId: job.origin.sourceTurnId
    };
    await writeEvent?.(payload);
    eventBus?.emit({
      id: crypto.randomUUID(),
      type: "event",
      topic: "runtime",
      sessionId: job.sessionId,
      sessionIncarnation: publicIncarnationTag(incarnation),
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      payload: {
        ...payload,
        _subTopic: "runtime",
        _subType: "runtime.deferred"
      }
    });
  }
  for (const sessionId of new Set(queued.map(({ job }) => job.sessionId)))
    deps.worker?.wake(sessionId);
}
export {
  announceDeferredRuntimeJobs,
  announceQueuedRuntimeJobs,
  provideRequestJobCredentials,
  publishDeferredRuntimeJobs,
  requestJobServices,
  withSettledExecutionLock,
  withSettledSessionLock
};
