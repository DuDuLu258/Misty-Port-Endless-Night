import {
  approvalVerdictResponse,
  hasServerCodeGrant
} from "../approval-verdict.js";
import { z } from "zod";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import { findCommittedInteraction } from "@covel/runtime";
import { errorBody } from "../../../api-error.js";
import { runnablePluginIds } from "../session/plugins.js";
import { sessionApprovalScope } from "../session/session-guard.js";
import { requireAccess } from "../../../host-profile.js";
const submissionTargets = z.object({
  turnId: z.string().min(1),
  submissions: z.array(z.object({ interactionId: z.string().min(1) })).min(1)
});
async function preflightFormApprovals(c, session, payload) {
  const parsed = submissionTargets.safeParse(payload);
  if (!parsed.success) return;
  const messages = await c.get("store").listTurnMessages(session.id, { turnId: parsed.data.turnId });
  const registry = c.get("pluginRegistry");
  const providers = /* @__PURE__ */ new Set();
  for (const { interactionId } of parsed.data.submissions) {
    const located = findCommittedInteraction(
      messages,
      parsed.data.turnId,
      interactionId
    );
    if (!located || located.interaction.validation === void 0) continue;
    const pluginId = located.message.sourcePluginId;
    if (!pluginId) continue;
    if (!runnablePluginIds(session.activePlugins, registry).includes(pluginId))
      return c.json(
        errorBody("Form provider is not active", {
          code: "form_provider_inactive"
        }),
        400
      );
    const entry = registry.get(pluginId);
    if (!entry)
      return c.json(
        errorBody("Form provider is unavailable", {
          code: "form_provider_unavailable"
        }),
        400
      );
    const validation = located.interaction.validation;
    if (validation && typeof validation === "object" && !Array.isArray(validation)) {
      const name = validation.name;
      if (typeof name === "string" && name && !entry.packageManifest?.plugin.contributes?.forms?.includes(name))
        return c.json(
          errorBody(
            `Form validator "${name}" is not declared by plugin "${pluginId}"; regenerate the form`,
            {
              code: "form_validator_undeclared",
              details: { pluginId, validator: name }
            }
          ),
          400
        );
    }
    providers.add(pluginId);
  }
  const gate = c.get("rpcApprovalGate");
  for (const pluginId of providers) {
    const entry = registry.get(pluginId);
    const trust = getPluginTrustInfo(pluginId, entry.source);
    if (trust.autoLoad) continue;
    const denied = requireAccess(c, "plugin.community");
    if (denied) return denied;
    const scope = sessionApprovalScope(session, pluginId);
    if (hasServerCodeGrant(gate, session, pluginId)) continue;
    const verdict = gate.evaluate({
      sessionId: session.id,
      sessionScope: scope,
      pluginId,
      action: COMMUNITY_SERVER_CODE_ACTION,
      payload: { operation: "submit-interaction" },
      trustLevel: trust.source,
      description: `Load form validation for community plugin ${pluginId}`
    });
    const verdictResponse = approvalVerdictResponse(c, verdict, {
      message: "Resolve pending approvals before submitting this form",
      code: "approval_queue_full"
    });
    if (verdictResponse) return verdictResponse;
  }
}
export {
  preflightFormApprovals
};
