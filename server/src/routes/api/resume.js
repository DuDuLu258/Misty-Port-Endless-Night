import { sessionEventBus } from "./session/session-events.js";
import { preflightRuntimeApprovals } from "./actions/approval-preflight.js";
import { commitExecution } from "./commit-execution.js";
import { resolveMediaImageFlow } from "./media-image-flow.js";
import {
  requestJobServices,
  announceDeferredRuntimeJobs,
  withSettledExecutionLock
} from "./plugin-rpc/settled-request.js";
import {
  enqueueDeferredRuntimeJobs
} from "./plugin-rpc/runtime-job-enqueue.js";
import { Hono } from "hono";
import { trackRequestWork } from "../../application-work.js";
import { z } from "zod";
import { validateResumeData } from "../../lib/resume-schema.js";
import {
  resumeSuspendedRuntime,
  snapshotUserSettings,
  createTurnEmitter,
  runWithHookScope,
  suspensionOutdatedReason
} from "@covel/runtime";
import {
  CONCEALED_FAILURE_MESSAGE,
  concealedRuntimeIds,
  DEFAULT_LOCALE
} from "@covel/shared";
import {
  errorBody,
  listBody,
  logRequestError,
  okBody,
  parseJsonBody
} from "../../api-error.js";
import { resolveSessionParam } from "./session/session-guard.js";
import {
  readLockedSession,
  withLockedSessionMutation
} from "./session/locked-mutation.js";
import {
  maybeSweepExpiredSuspensions,
  requestSuspensionSweepDeps
} from "./suspension-sweep.js";
import {
  abandonSuspension,
  requestSuspensionAbandonDeps
} from "./suspension-abandon.js";
import {
  readPluginUserSettings,
  loadSessionPluginUserSettings
} from "./plugin-user-settings.js";
import { buildResumeTurnExecutorDeps } from "./turn-execution-deps.js";
import { buildSessionHookScope } from "./session/hook-scope.js";
const resumeRoutes = new Hono();
const OUTDATED_MESSAGES = {
  "session-moved-on": "This request is out of date: the story has moved on since it was asked. It has been withdrawn.",
  "plugin-updated": "This request is out of date: its plugin was updated since it was asked. It has been withdrawn.",
  "data-changed": "This request is out of date: what it would change was changed since it was asked. It has been withdrawn."
};
async function voidOutdatedSuspension(c, playerSettings, suspension, reason) {
  await abandonSuspension(
    requestSuspensionAbandonDeps(c, playerSettings),
    suspension
  );
  return c.json(
    errorBody(OUTDATED_MESSAGES[reason], {
      code: "suspension_outdated",
      details: { reason }
    }),
    409
  );
}
resumeRoutes.post("/:id/suspensions/:suspensionId/resume", async (c) => {
  const sessionId = c.req.param("id");
  const suspensionId = c.req.param("suspensionId");
  const store = c.get("store");
  const decodedUserSettings = readPluginUserSettings(c);
  if (!decodedUserSettings.ok) return decodedUserSettings.response;
  void trackRequestWork(
    c,
    () => maybeSweepExpiredSuspensions(requestSuspensionSweepDeps(c))
  );
  const pluginRegistry = c.get("pluginRegistry");
  const parsedBody = await parseJsonBody(
    c,
    z.object({ data: z.unknown() }).strict()
  );
  if (parsedBody instanceof Response) return parsedBody;
  const { data } = parsedBody.body;
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const suspension = await store.getSuspension(suspensionId);
  if (!suspension) {
    return c.json(errorBody("Suspension not found"), 404);
  }
  if (suspension.sessionId !== sessionId) {
    return c.json(errorBody("Suspension not found"), 404);
  }
  if (suspension.resolvedAt) {
    return c.json(errorBody("Suspension already resolved"), 409);
  }
  const approval = preflightRuntimeApprovals(c, guard.session, [
    suspension.runtimeId
  ]);
  if (approval) return approval;
  const validationError = validateResumeData(data, suspension.resumeSchema);
  if (validationError !== null) {
    return c.json(
      errorBody(`Resume data validation failed: ${validationError.message}`, {
        code: validationError.code
      }),
      400
    );
  }
  const hookPipeline = c.get("hookPipeline");
  const rootEventBus = c.get("eventBus");
  const eventBus = rootEventBus && sessionEventBus(rootEventBus, guard.session);
  const prepareToolsForSession = c.get("prepareToolsForSession");
  let ownClaim;
  const releaseClaim = async () => {
    if (ownClaim === void 0) return;
    try {
      await store.releaseSuspensionClaim(suspensionId, ownClaim);
      ownClaim = void 0;
    } catch (releaseErr) {
      console.warn(
        "[resume] failed to release suspension claim after error:",
        releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
      );
    }
  };
  try {
    return await withSettledExecutionLock(c, sessionId, async () => {
      c.get("requestWork")?.signal.throwIfAborted();
      const liveSession = await readLockedSession({
        c,
        store,
        sessionId,
        expectedSession: guard.session,
        allowedStatuses: ["active"]
      });
      if (liveSession instanceof Response) return liveSession;
      const liveSuspension = await store.getSuspension(suspensionId);
      if (!liveSuspension || liveSuspension.sessionId !== sessionId) {
        return c.json(errorBody("Suspension not found"), 404);
      }
      if (liveSuspension.resolvedAt) {
        return c.json(errorBody("Suspension already resolved"), 409);
      }
      const liveApproval = preflightRuntimeApprovals(c, liveSession, [
        liveSuspension.runtimeId
      ]);
      if (liveApproval) return liveApproval;
      const liveValidationError = validateResumeData(
        data,
        liveSuspension.resumeSchema
      );
      if (liveValidationError !== null) {
        return c.json(
          errorBody(
            `Resume data validation failed: ${liveValidationError.message}`,
            { code: liveValidationError.code }
          ),
          400
        );
      }
      pluginRegistry.syncSessionActivations(
        sessionId,
        liveSession.activePlugins
      );
      const activeRuntimes = pluginRegistry.getActiveRuntimes(sessionId);
      const effectiveManifest = activeRuntimes.find((rt) => rt.name === liveSuspension.runtimeId);
      if (!effectiveManifest) {
        return c.json(
          errorBody(
            `Runtime "${liveSuspension.runtimeId}" not found in registry`
          ),
          404
        );
      }
      const outdated = await suspensionOutdatedReason(
        store,
        liveSuspension,
        effectiveManifest
      );
      if (outdated) {
        return voidOutdatedSuspension(
          c,
          decodedUserSettings.settings,
          liveSuspension,
          outdated
        );
      }
      const emitter = createTurnEmitter({
        store,
        ...eventBus ? { eventBus } : {},
        sessionId,
        turnId: suspension.turnId,
        concealedRuntimeIds: concealedRuntimeIds(activeRuntimes)
      });
      const userSettings = snapshotUserSettings(
        await loadSessionPluginUserSettings(
          store,
          liveSession,
          decodedUserSettings.settings
        )
      );
      const hookScope = buildSessionHookScope({
        pluginRegistry,
        activePluginIds: liveSession.activePlugins,
        userSettings,
        locale: liveSession.locale
      });
      return runWithHookScope(hookScope, async () => {
        c.get("requestWork")?.signal.throwIfAborted();
        const claimed = await store.claimSuspension(suspensionId);
        if (claimed === null) {
          return c.json(errorBody("Suspension already resolved"), 409);
        }
        ownClaim = claimed;
        await prepareToolsForSession?.(sessionId);
        const resumeDeps = {
          ...buildResumeTurnExecutorDeps(c, emitter, eventBus),
          hookScope
        };
        const execution = await resumeSuspendedRuntime(
          liveSuspension,
          data,
          effectiveManifest,
          resumeDeps,
          { userSettings, activeRuntimes }
        );
        const { result } = execution;
        if (result.status !== "success" || !result.output) {
          await releaseClaim();
          const message = `Resume failed: ${result.error ?? `runtime ended with status ${result.status}`}`;
          logRequestError(c, "[resume] runtime failed", new Error(message));
          return c.json(
            errorBody(
              effectiveManifest?.concealed ? `Resume failed: ${CONCEALED_FAILURE_MESSAGE}` : message
            ),
            500
          );
        }
        const releasedJobs = execution.commit.releasedRuntimeJobs ?? [];
        const queuedRuntimeJobs = [];
        const outcome = await commitExecution({
          ...releasedJobs.length > 0 ? {
            extraInTx: async (tx) => {
              queuedRuntimeJobs.push(
                ...await enqueueDeferredRuntimeJobs(tx, {
                  sessionId,
                  session: liveSession,
                  activeRuntimes,
                  descriptors: releasedJobs,
                  locale: liveSession.locale ?? DEFAULT_LOCALE,
                  ...userSettings ? { userSettings } : {},
                  skipInactive: true,
                  registerCredentials: (key, maxQueueMs) => {
                    const services = requestJobServices(c);
                    if (services)
                      c.get("runtimeJobCredentials")?.register(
                        key,
                        services,
                        maxQueueMs
                      );
                  }
                })
              );
            }
          } : {},
          memorySystem: c.get("memorySystem"),
          imageFlowRuntimeIds: (await resolveMediaImageFlow(
            store,
            c.get("pluginExtensions"),
            sessionId
          ))?.assetRuntimeIds,
          signal: c.get("requestWork")?.signal,
          completion: {
            kind: "resume",
            turnId: suspension.turnId,
            suspensionId: suspension.id,
            pluginId: effectiveManifest.pluginId,
            runtimeId: effectiveManifest.name
          },
          mediaStore: resumeDeps.mediaStore,
          onFinalized: (outcome2) => {
            if (outcome2.status === "committed") ownClaim = void 0;
          },
          store,
          execution,
          ...hookPipeline ? { hookPipeline } : {},
          ...eventBus ? { eventBus } : {},
          emitter
        });
        if (outcome.code === "suspension-data-changed") {
          ownClaim = void 0;
          return voidOutdatedSuspension(
            c,
            decodedUserSettings.settings,
            liveSuspension,
            "data-changed"
          );
        }
        if (outcome.status !== "committed") {
          await releaseClaim();
          const detail = outcome.error ?? outcome.failedProposals.map((fp) => `${fp.proposal.type}: ${fp.error}`).join("; ");
          const message = `Resume commit failed: ${detail}. The suspension remains unresolved and can be retried.`;
          logRequestError(c, "[resume] commit failed", new Error(message));
          return c.json(errorBody(message), 500);
        }
        const events = outcome.events;
        await announceDeferredRuntimeJobs(c, queuedRuntimeJobs);
        return c.json({ result, events });
      });
    });
  } catch (err) {
    await releaseClaim();
    throw err;
  }
});
resumeRoutes.delete("/:id/suspensions/:suspensionId", async (c) => {
  const decodedUserSettings = readPluginUserSettings(c);
  if (!decodedUserSettings.ok) return decodedUserSettings.response;
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const sessionId = c.req.param("id");
  const suspensionId = c.req.param("suspensionId");
  const store = c.get("store");
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId,
    expectedSession: guard.session,
    allowedStatuses: "any",
    mutate: async () => {
      const suspension = await store.getSuspension(suspensionId);
      if (!suspension || suspension.sessionId !== sessionId) {
        return c.json(errorBody("Suspension not found"), 404);
      }
      await abandonSuspension(
        requestSuspensionAbandonDeps(c, decodedUserSettings.settings),
        suspension
      );
      return c.json(okBody({ suspensionId }));
    }
  });
});
resumeRoutes.get("/:id/suspensions", async (c) => {
  const sessionId = c.req.param("id");
  const store = c.get("store");
  void trackRequestWork(
    c,
    () => maybeSweepExpiredSuspensions(requestSuspensionSweepDeps(c))
  );
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const suspensions = (await store.listSuspensions(sessionId)).filter(
    (suspension) => !suspension.resolvedAt
  );
  return c.json(listBody(suspensions.map(suspensionSummary)));
});
function suspensionSummary(suspension) {
  return {
    id: suspension.id,
    sessionId: suspension.sessionId,
    turnId: suspension.turnId,
    runtimeId: suspension.runtimeId,
    pluginId: suspension.pluginId,
    reason: suspension.reason,
    resumeSchema: suspension.resumeSchema,
    createdAt: suspension.createdAt
  };
}
export {
  resumeRoutes,
  suspensionSummary
};
