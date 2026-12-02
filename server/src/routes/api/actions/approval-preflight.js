import { approvalVerdictResponse } from "../approval-verdict.js";
import {
  pluginRuntimeManifests,
  getPluginTrustInfo,
  resolveRuntimeProviders
} from "@covel/plugin-loader";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import { sessionApprovalScope } from "../session/session-guard.js";
import { runnablePluginIds } from "../session/plugins.js";
import { requireAccess } from "../../../host-profile.js";
function preflightActionApprovals(c, session, request) {
  const retryTargets = request.type === "retry_runtime" ? [request.payload.runtimeId] : request.type === "retry_failed_runtimes" ? request.payload.runtimeIds : void 0;
  return preflightApprovals(
    c,
    session,
    (manifest) => retryTargets ? retryTargets.includes(manifest.name) : manifest.trigger?.type !== "manual",
    "session-action"
  );
}
function preflightRuntimeApprovals(c, session, runtimeIds) {
  return preflightApprovals(
    c,
    session,
    (manifest) => runtimeIds.includes(manifest.name),
    "resume"
  );
}
function preflightApprovals(c, session, selected, operation) {
  const registry = c.get("pluginRegistry");
  const gate = c.get("rpcApprovalGate");
  const manifests = resolveRuntimeProviders(
    runnablePluginIds(session.activePlugins, registry).flatMap((id) => {
      const entry = registry.get(id);
      return entry ? pluginRuntimeManifests(entry).map((record) => record.manifest) : [];
    })
  );
  for (const manifest of manifests) {
    if (!selected(manifest)) continue;
    const trust = getPluginTrustInfo(
      manifest.pluginId,
      registry.get(manifest.pluginId)?.source
    );
    if (trust.autoLoad) continue;
    const denied = requireAccess(c, "plugin.community");
    if (denied) return denied;
    const scope = sessionApprovalScope(session, manifest.pluginId);
    for (const action of [
      COMMUNITY_SERVER_CODE_ACTION,
      `runtime:${manifest.name}`
    ]) {
      if (gate.hasGrant(session.id, manifest.pluginId, action, scope)) continue;
      const verdict = gate.evaluate({
        sessionId: session.id,
        sessionScope: scope,
        pluginId: manifest.pluginId,
        action,
        payload: { operation },
        trustLevel: trust.source,
        description: `Authorize ${action} for this session`
      });
      const verdictResponse = approvalVerdictResponse(c, verdict, {
        message: "Resolve pending approvals before starting another action",
        code: "approval_queue_full"
      });
      if (verdictResponse) return verdictResponse;
    }
  }
}
export {
  preflightActionApprovals,
  preflightRuntimeApprovals
};
