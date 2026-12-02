import { sessionEventBus } from "./session/session-events.js";
import {
  applySuspensionAbandonTx,
  planSuspensionAbandon,
  settleAbandonedSetupAttempt,
  settleAbandonedSuspensionJobs
} from "@covel/runtime";
import {
  DEFAULT_LOCALE
} from "@covel/shared";
import {
  enqueueDeferredRuntimeJobs
} from "./plugin-rpc/runtime-job-enqueue.js";
import {
  publishDeferredRuntimeJobs,
  requestJobServices
} from "./plugin-rpc/settled-request.js";
import { loadSessionPluginUserSettings } from "./plugin-user-settings.js";
function requestSuspensionAbandonDeps(c, playerSettings) {
  const eventBus = c.get("eventBus");
  const worker = c.get("runtimeJobWorker");
  return {
    store: c.get("store"),
    pluginRegistry: c.get("pluginRegistry"),
    ...eventBus ? { eventBus } : {},
    ...worker ? { worker } : {},
    ...playerSettings ? { playerSettings } : {},
    registerCredentials: (key, maxQueueMs) => {
      const services = requestJobServices(c);
      if (services)
        c.get("runtimeJobCredentials")?.register(key, services, maxQueueMs);
    }
  };
}
function heldJobsRelease(deps, sessionId) {
  const queued = [];
  return {
    enqueueInTx: async (tx, jobs) => {
      if (jobs.length === 0) return;
      const session = await tx.getSession(sessionId);
      if (!session) return;
      deps.pluginRegistry.syncSessionActivations(
        session.id,
        session.activePlugins
      );
      const userSettings = await loadSessionPluginUserSettings(
        tx,
        session,
        deps.playerSettings
      );
      queued.push(
        ...await enqueueDeferredRuntimeJobs(tx, {
          sessionId: session.id,
          session,
          activeRuntimes: deps.pluginRegistry.getActiveRuntimes(session.id),
          descriptors: jobs,
          locale: session.locale ?? DEFAULT_LOCALE,
          ...userSettings ? { userSettings } : {},
          // A runtime switched off since the turn has no job to run.
          skipInactive: true,
          ...deps.registerCredentials ? { registerCredentials: deps.registerCredentials } : {}
        })
      );
    },
    publish: async () => {
      await publishDeferredRuntimeJobs(
        { eventBus: deps.eventBus, worker: deps.worker },
        queued
      );
      return queued;
    }
  };
}
async function activeManifest(deps, suspension) {
  const session = await deps.store.getSession(suspension.sessionId);
  if (!session) return void 0;
  deps.pluginRegistry.syncSessionActivations(session.id, session.activePlugins);
  return deps.pluginRegistry.getActiveRuntimes(session.id).find((runtime) => runtime.name === suspension.runtimeId);
}
async function abandonSuspension(deps, suspension) {
  const { store } = deps;
  const session = await store.getSession(suspension.sessionId);
  const eventBus = deps.eventBus && session ? sessionEventBus(deps.eventBus, session) : void 0;
  const plan = await planSuspensionAbandon(store, suspension);
  const release = heldJobsRelease(deps, suspension.sessionId);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await store.withTransaction(async (tx) => {
    await applySuspensionAbandonTx(tx, plan, now);
    await release.enqueueInTx(tx, plan.releasedRuntimeJobs);
  });
  await settleAbandonedSuspensionJobs(
    { store, ...eventBus ? { eventBus } : {} },
    suspension
  );
  await settleAbandonedSetupAttempt(
    store,
    suspension,
    await activeManifest(deps, suspension),
    now
  );
  return release.publish();
}
export {
  abandonSuspension,
  heldJobsRelease,
  requestSuspensionAbandonDeps
};
