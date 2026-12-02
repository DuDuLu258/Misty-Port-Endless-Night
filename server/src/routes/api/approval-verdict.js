import {
  COMMUNITY_SERVER_CODE_ACTION
} from "@covel/approval";
import { errorBody } from "../../api-error.js";
import { sessionApprovalScope } from "./session/session-guard.js";
function hasServerCodeGrant(gate, session, pluginId) {
  return gate.hasGrant(
    session.id,
    pluginId,
    COMMUNITY_SERVER_CODE_ACTION,
    sessionApprovalScope(session, pluginId)
  );
}
function approvalVerdictResponse(c, verdict, rejected) {
  if (verdict.status === "pending") {
    return c.json(
      {
        status: "approval-required",
        approvalId: verdict.approvalId,
        pending: verdict.pending
      },
      202
    );
  }
  if (verdict.status === "rejected") {
    const message = typeof rejected.message === "string" ? rejected.message : rejected.message(verdict.limit);
    return c.json(errorBody(message, { code: rejected.code }), 429);
  }
}
export {
  approvalVerdictResponse,
  hasServerCodeGrant
};
