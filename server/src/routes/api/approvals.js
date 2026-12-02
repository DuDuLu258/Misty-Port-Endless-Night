import { Hono } from "hono";
import { z } from "zod";
import {
  COMMUNITY_SERVER_CODE_ACTION
} from "@covel/approval";
import { errorBody, listBody, okBody, parseJsonBody } from "../../api-error.js";
import {
  checkSessionOwner,
  resolveSessionById,
  checkSessionOwnerById,
  rotateSessionApprovalScope,
  sessionApprovalScope
} from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
import { requireAccess } from "../../host-profile.js";
const decisionBodySchema = z.object({
  decision: z.enum(["allow", "deny"]),
  scope: z.enum(["once", "session"]).optional()
});
const approvalRoutes = new Hono();
const sessionApprovalRoutes = new Hono();
sessionApprovalRoutes.get("/:id/approvals", async (c) => {
  const gate = c.get("rpcApprovalGate");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionById(c, sessionId);
  if (!guard.ok) return guard.response;
  const session = guard.session;
  const current = gate.listAllPendingForSession(sessionId).filter(
    (pending) => gate.pendingMatchesScope(
      pending.approvalId,
      sessionApprovalScope(session, pending.pluginId)
    )
  );
  return c.json(listBody(current));
});
sessionApprovalRoutes.delete("/:id/approvals", async (c) => {
  const gate = c.get("rpcApprovalGate");
  const sessionId = c.req.param("id");
  const pluginId = c.req.query("pluginId");
  const store = c.get("store");
  const denied = await checkSessionOwnerById(c, store, sessionId);
  if (denied) return denied;
  const session = await store.getSession(sessionId);
  if (!session) {
    const cleared = gate.revoke(sessionId, pluginId || void 0);
    return c.json(okBody({ cleared }));
  }
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId,
    expectedSession: session,
    allowedStatuses: "any",
    mutate: async (liveSession) => {
      await store.updateSession(sessionId, {
        metadata: rotateSessionApprovalScope(
          liveSession,
          pluginId || void 0
        ),
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      const cleared = gate.revoke(sessionId, pluginId || void 0);
      return c.json(okBody({ cleared }));
    }
  });
});
approvalRoutes.post("/:approvalId/decision", async (c) => {
  const gate = c.get("rpcApprovalGate");
  const approvalId = c.req.param("approvalId");
  const pendingForAuth = gate.getPending(approvalId);
  if (!pendingForAuth) {
    return c.json(
      errorBody(`unknown approvalId: ${approvalId}`, {
        code: "approval_not_found"
      }),
      404
    );
  }
  const session = await c.get("store").getSession(pendingForAuth.sessionId);
  if (!session) {
    return c.json(
      errorBody(`Session not found: ${pendingForAuth.sessionId}`, {
        code: "session_not_found"
      }),
      404
    );
  }
  const denied = checkSessionOwner(c, session);
  if (denied) return denied;
  if (pendingForAuth.trustLevel === "community") {
    const operatorDenied = requireAccess(c, "plugin.community");
    if (operatorDenied) return operatorDenied;
  }
  const parsedBody = await parseJsonBody(c, decisionBodySchema);
  if (parsedBody instanceof Response) return parsedBody;
  const body = parsedBody.body;
  if (body.decision === "allow" && (pendingForAuth.action === COMMUNITY_SERVER_CODE_ACTION || pendingForAuth.action.startsWith("runtime:")) && body.scope !== "session") {
    return c.json(
      errorBody(
        "runtime and plugin server-code approvals require session scope"
      ),
      400
    );
  }
  const decision = {
    approvalId,
    decision: body.decision,
    ...body.decision === "allow" && body.scope ? { scope: body.scope } : {},
    decidedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  const accepted = await withLockedSessionMutation({
    c,
    store: c.get("store"),
    sessionLock: c.get("sessionLock"),
    sessionId: pendingForAuth.sessionId,
    expectedSession: session,
    allowedStatuses: "any",
    mutate: async (liveSession) => {
      const livePending = gate.getPending(approvalId);
      if (!livePending) {
        return c.json(
          errorBody(`unknown approvalId: ${approvalId}`, {
            code: "approval_not_found"
          }),
          404
        );
      }
      if (livePending.sessionId !== pendingForAuth.sessionId) {
        return c.json(
          errorBody("Approval session changed while deciding", {
            code: "approval_scope_changed"
          }),
          409
        );
      }
      const result = gate.decide(
        decision,
        sessionApprovalScope(liveSession, livePending.pluginId)
      );
      if (!result.ok) {
        return c.json(
          errorBody(result.error, {
            code: result.reason === "scope-changed" ? "approval_scope_changed" : "approval_not_found"
          }),
          result.reason === "scope-changed" ? 409 : 404
        );
      }
      return result.pending;
    }
  });
  if (accepted instanceof Response) return accepted;
  let runtimeLoadErrors = [];
  if (decision.decision === "allow") {
    try {
      await c.get("activatePluginServerCode")?.(
        accepted.pluginId,
        accepted.sessionId
      );
      const approvedRuntime = accepted.action.startsWith("runtime:") ? accepted.action.slice("runtime:".length) : void 0;
      runtimeLoadErrors = (await c.get("preloadPluginRuntimes")?.(
        accepted.pluginId,
        accepted.sessionId
      ) ?? []).filter(
        (failure) => !approvedRuntime || failure.runtimeId === approvedRuntime
      );
    } catch (err) {
      console.warn(
        `[approvals] plugin entry activation failed for ${accepted.pluginId}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
  return c.json({
    ok: true,
    decision: decision.decision,
    scope: decision.scope ?? "once",
    pending: accepted,
    ...runtimeLoadErrors.length > 0 ? { runtimeLoadErrors } : {}
  });
});
export {
  approvalRoutes,
  sessionApprovalRoutes
};
