import {
  approvalVerdictResponse,
  hasServerCodeGrant
} from "../approval-verdict.js";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import { snapshotUserSettings } from "@covel/runtime";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import { errorBody } from "../../../api-error.js";
import { loadSessionPluginUserSettings } from "../plugin-user-settings.js";
import { sessionApprovalScope } from "../session/session-guard.js";
import { enqueueEventFollowers } from "./runtime-job-enqueue.js";
import { requireLiveScope, runtimeQueueErrorResponse } from "./runtime-turn.js";
import {
  announceQueuedRuntimeJobs,
  withSettledSessionLock
} from "./settled-request.js";
import { requireAccess } from "../../../host-profile.js";
async function dispatchPluginEvent(c, session, body, playerSettings) {
  const store = c.get("store");
  const sessionId = session.id;
  const pluginRegistry = c.get("pluginRegistry");
  const sessionLock = c.get("sessionLock");
  const data = body.payload ?? {};
  const activeRuntimes = await withSettledSessionLock(
    c,
    sessionId,
    async () => {
      const live = await store.getSession(sessionId);
      pluginRegistry.syncSessionActivations(
        sessionId,
        live?.activePlugins ?? []
      );
      return pluginRegistry.getActiveRuntimes(sessionId);
    }
  );
  const directory = c.get("eventDirectory");
  if (!directory) {
    return c.json(
      errorBody("event directory is not available", {
        code: "event_directory_unavailable"
      }),
      503
    );
  }
  const checked = await directory.validateOwn(
    sessionId,
    body.pluginId,
    body.topic,
    data
  );
  if (!checked.ok) {
    return c.json(
      errorBody(checked.reason, {
        code: checked.code === "not-declared" ? "event_not_declared" : "event_payload_invalid"
      }),
      checked.code === "not-declared" ? 404 : 400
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
    action: needsServerCodeGrant ? COMMUNITY_SERVER_CODE_ACTION : `event:${body.topic}`,
    payload: data,
    trustLevel: trustInfo.source,
    description: needsServerCodeGrant ? `Load server-side code for community plugin ${body.pluginId}` : `Emit event ${body.topic}`
  });
  const verdictResponse = approvalVerdictResponse(c, verdict, {
    message: (limit) => `approval queue is full (limit ${limit}); try again after resolving pending approvals`,
    code: "queue_full"
  });
  if (verdictResponse) return verdictResponse;
  const subscribers = activeRuntimes.filter(
    (runtime) => runtime.trigger?.type === "event" && runtime.trigger.topic === body.topic
  );
  for (const runtime of subscribers) {
    const source = getPluginTrustInfo(
      runtime.pluginId,
      pluginRegistry.get(runtime.pluginId)?.source
    ).source;
    if (source !== "community") continue;
    const operatorDenied = requireAccess(c, "plugin.community");
    if (operatorDenied) return operatorDenied;
    const scope = sessionApprovalScope(session, runtime.pluginId);
    const needsServerCode = !hasServerCodeGrant(
      gate,
      session,
      runtime.pluginId
    );
    const subscriberVerdict = gate.evaluate({
      sessionId,
      sessionScope: scope,
      pluginId: runtime.pluginId,
      action: needsServerCode ? COMMUNITY_SERVER_CODE_ACTION : `runtime:${runtime.name}`,
      payload: data,
      trustLevel: source,
      description: needsServerCode ? `Load server-side code for community plugin ${runtime.pluginId}` : runtime.description
    });
    const subscriberVerdictResponse = approvalVerdictResponse(
      c,
      subscriberVerdict,
      {
        message: (limit) => `approval queue is full (limit ${limit}); try again after resolving pending approvals`,
        code: "queue_full"
      }
    );
    if (subscriberVerdictResponse) return subscriberVerdictResponse;
  }
  const eventId = crypto.randomUUID();
  if (subscribers.length === 0) {
    return c.json({
      status: "ok",
      eventId,
      topic: body.topic,
      deferredJobs: []
    });
  }
  const userSettings = await loadSessionPluginUserSettings(
    store,
    session,
    playerSettings
  );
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
        (tx) => enqueueEventFollowers(tx, {
          sessionId,
          activeRuntimes,
          followers: subscribers.map((runtime) => ({
            runtimeId: runtime.name,
            pluginId: runtime.pluginId,
            triggerEvent: { topic: body.topic, data }
          })),
          sourceTurnId: eventId,
          locale: live.locale,
          ...userSettings ? { userSettings: snapshotUserSettings(userSettings) } : {}
        })
      );
    });
  } catch (err) {
    return runtimeQueueErrorResponse(c, err);
  }
  announceQueuedRuntimeJobs(c, queued);
  return c.json({
    status: "ok",
    eventId,
    topic: body.topic,
    deferredJobs: queued.map(({ job }) => ({
      jobId: job.jobId,
      runtimeId: job.runtimeId
    }))
  });
}
export {
  dispatchPluginEvent
};
