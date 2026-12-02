import { readLockedSession } from "./locked-mutation.js";
import {
  approvalVerdictResponse,
  hasServerCodeGrant
} from "../approval-verdict.js";
import { publicSessionIncarnation } from "./session-guard.js";
import {
  provideRequestJobCredentials,
  withSettledSessionLock
} from "../plugin-rpc/settled-request.js";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import { errorBody, okBody } from "../../../api-error.js";
import {
  buildSessionPluginView,
  confirmedPluginIds,
  readSessionPluginSelection,
  resolveSessionPluginPlan,
  runnablePluginIds,
  storedPluginSelection,
  authorizedSessionPluginIds
} from "./plugins.js";
import { buildSessionCommandList } from "./commands.js";
import { importWorldDataForJoinedPlugins } from "../../../world-data/receiver-import.js";
import {
  boundDimensionProviderConflict,
  DimensionProviderConflictError
} from "../../../world-data/dimension-provider-conflict.js";
import { dimensionProvidersOf } from "../../../world-data/session-import/dimensions.js";
import {
  resolveSessionParam,
  rotateSessionApprovalScope,
  sessionApprovalScope,
  SESSION_DELETION_PENDING_KEY
} from "./session-guard.js";
import { requireAccess } from "../../../host-profile.js";
function boundDimensionProvider(session) {
  const bound = session.metadata?._dimensionProviderPluginId;
  return typeof bound === "string" && session.activePlugins.includes(bound) ? bound : void 0;
}
function droppedDimensionProvider(session, runningBefore, active, disabling) {
  const bound = boundDimensionProvider(session);
  if (!bound) return void 0;
  if (bound === disabling) return bound;
  return runningBefore.has(bound) && !active.includes(bound) ? bound : void 0;
}
function keepBoundDimensionProvider(session, confirmed) {
  const bound = boundDimensionProvider(session);
  return bound && !confirmed.includes(bound) ? [...confirmed, bound] : [...confirmed];
}
function dimensionProviderRequired(pluginId, registry) {
  const displayName = registry.get(pluginId)?.summary.displayName;
  return errorBody(
    `This change would disable "${pluginId}", which holds this session's dimensions and must stay enabled`,
    {
      code: "dimension_provider_required",
      details: { pluginId, ...displayName ? { displayName } : {} }
    }
  );
}
function dimensionProviderConflict(session, runningBefore, active, registry) {
  const bound = boundDimensionProvider(session);
  const others = dimensionProvidersOf(registry, active).filter(
    (id) => id !== bound
  );
  const candidates = bound ? [bound, ...others] : others;
  if (candidates.length < 2 || candidates.every((id) => id === bound || runningBefore.has(id)))
    return void 0;
  return bound ? boundDimensionProviderConflict(bound, others) : new DimensionProviderConflictError(candidates);
}
function registerSessionPluginRoutes(routes) {
  routes.get("/:id/plugins", async (c) => {
    const pluginRegistry = c.get("pluginRegistry");
    const id = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    if (await provideRequestJobCredentials(c, id) > 0)
      c.get("runtimeJobWorker")?.wake(id);
    if (guard.session.metadata?.[SESSION_DELETION_PENDING_KEY]) {
      return c.json(
        errorBody("Session deletion is in progress", {
          code: "session_deleting"
        }),
        409
      );
    }
    const view = buildSessionPluginView(guard.session, pluginRegistry, {
      isEntryPublished: c.get("isPluginEntryPublished"),
      authorized: authorizedSessionPluginIds(
        pluginRegistry,
        c.get("rpcApprovalGate"),
        guard.session
      )
    });
    return c.json({
      ...view,
      commands: buildSessionCommandList(view.resolution.active, pluginRegistry)
    });
  });
  routes.put("/:id/plugins/:pluginId", async (c) => {
    const store = c.get("store");
    const pluginRegistry = c.get("pluginRegistry");
    const id = c.req.param("id");
    const pluginId = c.req.param("pluginId");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const pluginEntry = pluginRegistry.get(pluginId);
    if (!pluginEntry) {
      return c.json(
        errorBody(`Plugin "${pluginId}" not found`, {
          code: "plugin_not_found"
        }),
        404
      );
    }
    const trust = getPluginTrustInfo(pluginId, pluginEntry.source);
    if (trust.source === "community") {
      const operatorDenied = requireAccess(c, "plugin.community");
      if (operatorDenied) return operatorDenied;
    }
    const approvalScope = sessionApprovalScope(guard.session, pluginId);
    const verdict = c.get("rpcApprovalGate").evaluate({
      sessionId: id,
      sessionScope: approvalScope,
      pluginId,
      action: COMMUNITY_SERVER_CODE_ACTION,
      payload: { operation: "enable" },
      trustLevel: trust.source,
      description: `Enable server-side code for plugin ${pluginId}`
    });
    const verdictResponse = approvalVerdictResponse(c, verdict, {
      message: (limit) => `approval queue is full (limit ${limit}); resolve pending approvals and retry`,
      code: "approval_queue_full"
    });
    if (verdictResponse) return verdictResponse;
    await c.get("activatePluginServerCode")?.(pluginId, id);
    return withSettledSessionLock(c, id, async () => {
      const session = await readLockedSession({
        c,
        store,
        sessionId: id,
        expectedSession: guard.session,
        allowedStatuses: ["active"]
      });
      if (session instanceof Response) return session;
      if (trust.source === "community" && sessionApprovalScope(session, pluginId) !== approvalScope) {
        return c.json(
          errorBody("Approval scope changed while enabling the plugin", {
            code: "approval_scope_changed"
          }),
          409
        );
      }
      const selection = readSessionPluginSelection(session);
      const requested = [
        pluginId,
        ...selection.requested.filter((id2) => id2 !== pluginId)
      ];
      const excluded = selection.excluded.filter((id2) => id2 !== pluginId);
      const { requiredContracts } = selection;
      const plan = resolveSessionPluginPlan(requested, pluginRegistry, {
        excluded,
        requiredContracts,
        authorized: authorizedSessionPluginIds(
          pluginRegistry,
          c.get("rpcApprovalGate"),
          session
        )
      });
      const rejected = plan.rejected.find((item) => item.pluginId === pluginId);
      if (rejected)
        return c.json(errorBody(rejected.reason, { code: rejected.code }), 409);
      const active = plan.active;
      const previouslyActive = new Set(
        runnablePluginIds(session.activePlugins, pluginRegistry)
      );
      const droppedProvider = droppedDimensionProvider(
        session,
        previouslyActive,
        active
      );
      if (droppedProvider)
        return c.json(
          dimensionProviderRequired(droppedProvider, pluginRegistry),
          409
        );
      const providerConflict = dimensionProviderConflict(
        session,
        previouslyActive,
        active,
        pluginRegistry
      );
      if (providerConflict)
        return c.json(
          errorBody(providerConflict.message, {
            code: providerConflict.code,
            details: { candidates: providerConflict.candidates }
          }),
          409
        );
      const confirmed = keepBoundDimensionProvider(
        session,
        confirmedPluginIds(plan, requested, pluginRegistry)
      );
      await pluginRegistry.applyPersistedActivations(
        id,
        confirmed,
        async () => {
          await store.updateSession(id, {
            activePlugins: confirmed,
            metadata: {
              ...session.metadata,
              pluginSelection: storedPluginSelection({
                requested,
                excluded,
                requiredContracts
              })
            },
            updatedAt: (/* @__PURE__ */ new Date()).toISOString()
          });
        },
        publicSessionIncarnation(session)
      );
      for (const previousPluginId of session.activePlugins) {
        if (!confirmed.includes(previousPluginId)) {
          c.get("rpcApprovalGate").revoke(id, previousPluginId);
        }
      }
      c.get("uiSlots")?.invalidateSession(id);
      const joined = active.filter(
        (activeId) => !previouslyActive.has(activeId)
      );
      let worldData;
      try {
        worldData = await importWorldDataForJoinedPlugins({
          store,
          mediaStore: c.get("mediaStore"),
          session,
          joined,
          worldsDirs: c.get("worldsDirs"),
          covelHome: c.get("covelHome"),
          now: (/* @__PURE__ */ new Date()).toISOString(),
          preflight: {
            activePlugins: active,
            registry: pluginRegistry,
            canExecuteProjection: (projectionPluginId) => hasServerCodeGrant(
              c.get("rpcApprovalGate"),
              session,
              projectionPluginId
            )
          }
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          `[sessions] world-data import for ${joined.join(", ")} failed: ${message}`
        );
        worldData = {
          receivers: [],
          imported: 0,
          conflicts: 0,
          notices: [
            {
              level: "error",
              message: `World data import failed: ${message}`
            }
          ]
        };
      }
      return c.json(
        okBody({
          activePluginIds: active,
          resolution: plan,
          ...worldData ? { worldData } : {}
        })
      );
    });
  });
  routes.delete("/:id/plugins/:pluginId", async (c) => {
    const store = c.get("store");
    const pluginRegistry = c.get("pluginRegistry");
    const id = c.req.param("id");
    const pluginId = c.req.param("pluginId");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    return withSettledSessionLock(c, id, async () => {
      const session = await readLockedSession({
        c,
        store,
        sessionId: id,
        expectedSession: guard.session,
        allowedStatuses: ["active"]
      });
      if (session instanceof Response) return session;
      const selection = readSessionPluginSelection(session);
      const requested = selection.requested.filter((id2) => id2 !== pluginId);
      const excluded = [.../* @__PURE__ */ new Set([...selection.excluded, pluginId])];
      const { requiredContracts } = selection;
      const plan = resolveSessionPluginPlan(requested, pluginRegistry, {
        excluded,
        requiredContracts,
        authorized: authorizedSessionPluginIds(
          pluginRegistry,
          c.get("rpcApprovalGate"),
          session
        )
      });
      const active = plan.active;
      const droppedProvider = droppedDimensionProvider(
        session,
        new Set(runnablePluginIds(session.activePlugins, pluginRegistry)),
        active,
        pluginId
      );
      if (droppedProvider)
        return c.json(
          dimensionProviderRequired(droppedProvider, pluginRegistry),
          409
        );
      const confirmed = keepBoundDimensionProvider(
        session,
        confirmedPluginIds(plan, requested, pluginRegistry)
      );
      await pluginRegistry.applyPersistedActivations(
        id,
        confirmed,
        async () => {
          await store.updateSession(id, {
            activePlugins: confirmed,
            metadata: {
              ...rotateSessionApprovalScope(session, pluginId),
              pluginSelection: storedPluginSelection({
                requested,
                excluded,
                requiredContracts
              })
            },
            updatedAt: (/* @__PURE__ */ new Date()).toISOString()
          });
        },
        publicSessionIncarnation(session)
      );
      c.get("rpcApprovalGate").revoke(id, pluginId);
      c.get("uiSlots")?.invalidateSession(id);
      return c.json(okBody({ activePluginIds: active, resolution: plan }));
    });
  });
}
export {
  registerSessionPluginRoutes
};
