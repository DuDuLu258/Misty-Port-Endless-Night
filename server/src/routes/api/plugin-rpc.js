import {
  approvalVerdictResponse,
  hasServerCodeGrant
} from "./approval-verdict.js";
import { sessionEventBus } from "./session/session-events.js";
import { resolveMediaImageFlow } from "./media-image-flow.js";
import {
  announceQueuedRuntimeJobs,
  withSettledSessionLock
} from "./plugin-rpc/settled-request.js";
import { Hono } from "hono";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import { snapshotUserSettings } from "@covel/runtime";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import { validatePluginRpcBody } from "./plugin-rpc/body.js";
import {
  readPluginUserSettings,
  loadSessionPluginUserSettings
} from "./plugin-user-settings.js";
import { requestSuspensionAbandonDeps } from "./suspension-abandon.js";
import {
  enqueueActivatedRuntimeJob,
  enqueueEventFollowers
} from "./plugin-rpc/runtime-job-enqueue.js";
import {
  createPluginRpcRuntimeTurnRunner,
  requireLiveScope,
  runtimeQueueErrorResponse
} from "./plugin-rpc/runtime-turn.js";
import { commitFailureMessage } from "./plugin-rpc/runtime-response.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import {
  resolveSessionById,
  sessionApprovalScope
} from "./session/session-guard.js";
import {
  parseSessionCommandInvocation,
  resolveSessionCommand
} from "./session/commands.js";
import { sessionPluginIds } from "./session/plugins.js";
import { buildTurnExecutorDeps } from "./turn-execution-deps.js";
import {
  concealResultSummaries,
  registeredConcealedRuntimeIds
} from "./concealed-runtimes.js";
import { errorBody, readJsonBody } from "../../api-error.js";
import { dispatchPluginAction } from "./plugin-rpc/action-dispatch.js";
import { dispatchPluginEvent } from "./plugin-rpc/event-dispatch.js";
import { requireAccess } from "../../host-profile.js";
const pluginRpcRoutes = new Hono();
function toApiErrorCode(code) {
  return code.replaceAll("-", "_");
}
pluginRpcRoutes.post("/:id/plugin-rpc", rateLimiter({ max: 30 }), async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const decodedUserSettings = readPluginUserSettings(c);
  if (!decodedUserSettings.ok) return decodedUserSettings.response;
  const guard = await resolveSessionById(c, sessionId);
  if (!guard.ok) return guard.response;
  const session = guard.session;
  if (session.status !== "active") {
    return c.json(
      errorBody(`session is ${session.status}; plugin RPC execution refused`, {
        code: "session_not_active"
      }),
      409
    );
  }
  const parsedJson = await readJsonBody(c);
  if (parsedJson instanceof Response) return parsedJson;
  const rawBody = parsedJson.body;
  const bodyResult = validatePluginRpcBody(rawBody);
  if (!bodyResult.ok) {
    return c.json(errorBody(bodyResult.error), bodyResult.status);
  }
  const body = bodyResult.body;
  let resolvedCommand;
  let commandInvocation;
  const commandInvocationId = body.kind === "command" ? crypto.randomUUID() : void 0;
  if (body.kind === "command") {
    resolvedCommand = resolveSessionCommand(
      body.commandId,
      sessionPluginIds(session, c.get("pluginRegistry")),
      c.get("pluginRegistry")
    );
    if (!resolvedCommand) {
      return c.json(
        errorBody(`command "${body.commandId}" is not active in this session`, {
          code: "command_not_active"
        }),
        404
      );
    }
    const parsed = parseSessionCommandInvocation(
      resolvedCommand,
      body,
      commandInvocationId
    );
    if (!parsed.ok) {
      return c.json(
        errorBody(parsed.message, { code: toApiErrorCode(parsed.code) }),
        400
      );
    }
    commandInvocation = parsed.invocation;
  }
  if (body.kind === "event") {
    return dispatchPluginEvent(c, session, body, decodedUserSettings.settings);
  }
  if (body.kind === "runtime") {
    const pluginRegistry = c.get("pluginRegistry");
    const eventBus = c.get("eventBus");
    const hookPipeline = c.get("hookPipeline");
    const sessionLock = c.get("sessionLock");
    const prepareToolsForSession = c.get("prepareToolsForSession");
    const activeRuntimes = await withSettledSessionLock(
      c,
      sessionId,
      async () => {
        const live = await store.getSession(sessionId);
        const livePlugins = live?.activePlugins;
        pluginRegistry.syncSessionActivations(sessionId, livePlugins ?? []);
        return pluginRegistry.getActiveRuntimes(sessionId);
      }
    );
    const target = activeRuntimes.find((rt) => rt.name === body.runtimeId);
    if (!target) {
      return c.json(
        errorBody(
          `runtime "${body.runtimeId}" not active in session ${sessionId}`,
          { code: "runtime_not_active" }
        ),
        404
      );
    }
    if (target.pluginId !== body.pluginId) {
      return c.json(
        errorBody(
          `runtime "${body.runtimeId}" belongs to plugin "${target.pluginId}", not "${body.pluginId}"`,
          { code: "plugin_mismatch" }
        ),
        400
      );
    }
    const entry = pluginRegistry.get(body.pluginId);
    const trustInfo = getPluginTrustInfo(body.pluginId, entry?.source);
    if (trustInfo.source === "community") {
      const operatorDenied = requireAccess(c, "plugin.community");
      if (operatorDenied) return operatorDenied;
    }
    const gate = c.get("rpcApprovalGate");
    const approvalScope = sessionApprovalScope(session, body.pluginId);
    const needsServerCodeGrant = trustInfo.source === "community" && !hasServerCodeGrant(gate, session, body.pluginId);
    const verdict = gate.evaluate({
      sessionId,
      sessionScope: approvalScope,
      pluginId: body.pluginId,
      action: needsServerCodeGrant ? COMMUNITY_SERVER_CODE_ACTION : `runtime:${body.runtimeId}`,
      payload: body.payload,
      trustLevel: trustInfo.source,
      description: needsServerCodeGrant ? `Load server-side code for community plugin ${body.pluginId}` : target.description
    });
    const verdictResponse = approvalVerdictResponse(c, verdict, {
      message: (limit) => `approval queue is full (limit ${limit}); try again after resolving pending approvals`,
      code: "queue_full"
    });
    if (verdictResponse) return verdictResponse;
    const userSettingsMap = await loadSessionPluginUserSettings(
      store,
      session,
      decodedUserSettings.settings
    );
    await prepareToolsForSession?.(sessionId);
    await c.get("activatePluginServerCode")?.(body.pluginId, sessionId);
    let retrySeedResults;
    if (body.retryFromTurnId) {
      const [row] = await store.queryTurnResults(sessionId, {
        turnId: body.retryFromTurnId,
        limit: 1
      });
      if (!row) {
        return c.json(
          errorBody(
            `turn "${body.retryFromTurnId}" has no persisted results in session ${sessionId}`,
            { code: "retry_turn_not_found" }
          ),
          404
        );
      }
      if (row.commitStatus !== "committed") {
        return c.json(
          errorBody(
            `turn "${body.retryFromTurnId}" has not committed; recover the original action first`,
            { code: "retry_source_not_committed" }
          ),
          409
        );
      }
      retrySeedResults = Array.isArray(row.runtimeResults) ? row.runtimeResults : [];
    }
    const turnId = crypto.randomUUID();
    const runtimeTurnRunner = createPluginRpcRuntimeTurnRunner({
      memorySystem: c.get("memorySystem"),
      resolveImageFlowRuntimeIds: async () => (await resolveMediaImageFlow(
        store,
        c.get("pluginExtensions"),
        sessionId
      ))?.assetRuntimeIds,
      withSettledLock: (fn, waitBudget) => withSettledSessionLock(c, sessionId, fn, waitBudget),
      withSnapshot: (fn, beforeCapture) => c.get("withPluginSnapshot")?.(sessionId, fn, beforeCapture) ?? sessionLock.withLock(sessionId, async () => beforeCapture?.()).then(fn),
      pluginRegistry,
      store,
      eventBus: sessionEventBus(eventBus, session),
      sessionLock,
      sessionId,
      session,
      activeRuntimes,
      approvalScopes: new Map(
        activeRuntimes.map((runtime) => [
          runtime.pluginId,
          sessionApprovalScope(session, runtime.pluginId)
        ])
      ),
      deps: buildTurnExecutorDeps(c),
      ...hookPipeline ? { hookPipeline } : {},
      heldJobs: requestSuspensionAbandonDeps(c, decodedUserSettings.settings)
    });
    const mode = target.execution ?? "sync";
    if (mode === "background" || body.expectsBackgroundFollower === true) {
      const expectFollower = mode !== "background" && body.expectsBackgroundFollower === true;
      let queued;
      try {
        queued = await sessionLock.withLock(sessionId, async () => {
          const live = await requireLiveScope(
            store,
            sessionId,
            body.pluginId,
            approvalScope
          );
          return store.withTransaction(
            (tx) => enqueueActivatedRuntimeJob(tx, {
              sessionId,
              session: live,
              pluginId: body.pluginId,
              runtimeId: body.runtimeId,
              activation: "manual",
              sourceTurnId: body.retryFromTurnId ?? turnId,
              turnId,
              locale: live.locale,
              ...userSettingsMap ? { userSettings: snapshotUserSettings(userSettingsMap) } : {},
              ...body.payload !== void 0 ? { input: body.payload } : {},
              ...body.retryFromTurnId ? { retryFromTurnId: body.retryFromTurnId } : {},
              ...expectFollower ? { expectFollower: true } : {}
            })
          );
        });
      } catch (err) {
        return runtimeQueueErrorResponse(c, err);
      }
      announceQueuedRuntimeJobs(c, [queued]);
      return c.json(
        {
          status: "accepted",
          jobId: queued.job.jobId,
          pending: true,
          turnId,
          runtimeId: queued.job.runtimeId,
          ...expectFollower ? { phase: "prompt" } : {}
        },
        202
      );
    }
    const followerJobs = [];
    try {
      const summary = await runtimeTurnRunner.runManualTurn({
        turnId,
        runtimeId: body.runtimeId,
        ...body.payload !== void 0 ? { payload: body.payload } : {},
        ...userSettingsMap ? { userSettings: userSettingsMap } : {},
        ...retrySeedResults ? { retrySeedResults, sourceTurnId: body.retryFromTurnId } : {},
        completeInTx: async (tx, result) => {
          followerJobs.push(
            ...await enqueueEventFollowers(tx, {
              sessionId,
              activeRuntimes,
              followers: result.deferredFollowers ?? [],
              sourceTurnId: result.turnId,
              sourceRuntimeId: body.runtimeId,
              locale: session.locale,
              ...userSettingsMap ? { userSettings: snapshotUserSettings(userSettingsMap) } : {}
            })
          );
        }
      });
      if (!summary.commit.committed) {
        if (summary.commit.dimensionConflict)
          return c.json(
            errorBody("dimension-version-conflict", {
              code: "dimension-version-conflict",
              details: {
                currentVersions: summary.commit.dimensionConflict.currentVersions
              }
            }),
            409
          );
        return c.json(
          errorBody(commitFailureMessage(summary.commit), {
            code: "turn_commit_failed",
            details: {
              turnId: summary.turnId,
              runtimeResults: concealResultSummaries(
                summary.runtimeResults,
                registeredConcealedRuntimeIds(pluginRegistry)
              )
            }
          }),
          500
        );
      }
      announceQueuedRuntimeJobs(c, followerJobs);
      const deferredJobs = followerJobs.map(({ job }) => ({
        jobId: job.jobId,
        runtimeId: job.runtimeId
      }));
      return c.json({
        status: "ok",
        turnId: summary.turnId,
        runtimeResults: concealResultSummaries(
          summary.runtimeResults,
          registeredConcealedRuntimeIds(pluginRegistry)
        ),
        durationMs: summary.durationMs,
        ...summary.abortReason ? { abortReason: summary.abortReason } : {},
        ...deferredJobs.length > 0 ? { deferredJobs } : {}
      });
    } catch (err) {
      return runtimeQueueErrorResponse(c, err);
    }
  }
  return dispatchPluginAction(
    c,
    session,
    body,
    resolvedCommand,
    commandInvocation,
    commandInvocationId
  );
});
export {
  pluginRpcRoutes
};
