import { hasServerCodeGrant } from "../approval-verdict.js";
import { Hono } from "hono";
import { z } from "zod";
import { errorBody, okBody, readJsonBody } from "../../../api-error.js";
import {
  prepareWorldDataSyncForSession,
  WorldDataSyncConflictError,
  syncWorldDataForSession,
  preflightWorldDataForSession
} from "../../../world-data/session-import.js";
import { DimensionProviderConflictError } from "../../../world-data/dimension-provider-conflict.js";
import {
  checkSessionOwner,
  sessionApprovalScope,
  resolveSessionById
} from "../session/session-guard.js";
import { withLockedSessionMutation } from "../session/locked-mutation.js";
const worldDataSyncRoutes = new Hono();
worldDataSyncRoutes.post("/:id/world-data/preflight", async (c) => {
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  const worldsDirs = c.get("worldsDirs");
  const covelHome = c.get("covelHome");
  const worldId = c.req.param("id");
  const parsedBody = z.record(z.string(), z.unknown()).safeParse(await c.req.json().catch(() => ({})));
  if (!parsedBody.success) {
    return c.json(errorBody("Body must be a JSON object"), 400);
  }
  const body = parsedBody.data;
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "preflight";
  const session = typeof body.sessionId === "string" ? await store.getSession(body.sessionId) : null;
  if (typeof body.sessionId === "string" && !session) {
    return c.json(errorBody("Session not found"), 404);
  }
  if (session) {
    const denied = checkSessionOwner(c, session);
    if (denied) return denied;
  }
  if (session && session.worldId !== worldId) {
    return c.json(errorBody("Session world mismatch"), 400);
  }
  const plugins = session ? session.activePlugins : Array.isArray(body.plugins) ? body.plugins.filter(
    (pluginId) => typeof pluginId === "string"
  ) : [];
  const result = await preflightWorldDataForSession({
    world: await store.getWorld(worldId),
    sessionId,
    worldId,
    worldsDirs,
    covelHome,
    now: (/* @__PURE__ */ new Date()).toISOString(),
    locale: session?.locale,
    preflight: {
      activePlugins: plugins,
      registry: pluginRegistry
    }
  });
  return c.json(result);
});
worldDataSyncRoutes.post("/:id/sync-data", async (c) => {
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  const worldsDirs = c.get("worldsDirs");
  const covelHome = c.get("covelHome");
  const mediaStore = c.get("mediaStore");
  const worldId = c.req.param("id");
  const parsedBody = z.record(z.string(), z.unknown()).safeParse(await c.req.json().catch(() => ({})));
  if (!parsedBody.success) {
    return c.json(errorBody("Body must be a JSON object"), 400);
  }
  const body = parsedBody.data;
  const sessionId = body.sessionId;
  if (typeof sessionId !== "string") {
    return c.json(errorBody("sessionId (string) is required"), 400);
  }
  const guard = await resolveSessionById(c, sessionId);
  if (!guard.ok) return guard.response;
  const session = guard.session;
  if (session.worldId !== worldId) {
    return c.json(errorBody("Session world mismatch"), 400);
  }
  const dryRun = body.dryRun !== false;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const syncOptions = (liveSession) => ({
    store,
    mediaStore,
    sessionId,
    worldId,
    worldsDirs,
    covelHome,
    now,
    dryRun,
    force: body.force === true,
    deferMediaFinalize: true,
    locale: liveSession.locale,
    preflight: {
      activePlugins: liveSession.activePlugins,
      registry: pluginRegistry,
      canExecuteProjection: (pluginId) => hasServerCodeGrant(c.get("rpcApprovalGate"), liveSession, pluginId)
    }
  });
  const prepared = await prepareWorldDataSyncForSession(syncOptions(session));
  const runSyncData = (liveSession) => syncWorldDataForSession({
    ...syncOptions(liveSession),
    prepared
  });
  const publicSyncResult = (result2) => ({
    ok: true,
    imported: result2.imported,
    dryRun: result2.dryRun,
    diagnostics: result2.diagnostics,
    planned: result2.planned,
    upserted: result2.upserted,
    deleted: result2.deleted,
    unchanged: result2.unchanged,
    conflicts: result2.conflicts
  });
  if (dryRun) {
    return c.json(publicSyncResult(await runSyncData(session)));
  }
  const sessionLock = c.get("sessionLock");
  if (!sessionLock) {
    return c.json(
      errorBody("Session mutation lock is unavailable", {
        code: "session_lock_unavailable"
      }),
      503
    );
  }
  let result;
  try {
    const locked = await withLockedSessionMutation({
      c,
      store,
      sessionLock,
      sessionId,
      expectedSession: session,
      allowedStatuses: ["active"],
      mutate: async (liveSession) => {
        if (liveSession.worldId !== worldId) {
          return c.json(errorBody("Session world mismatch"), 400);
        }
        const activePluginsUnchanged = liveSession.activePlugins.length === session.activePlugins.length && liveSession.activePlugins.every(
          (pluginId, index) => pluginId === session.activePlugins[index]
        );
        const approvalScopesUnchanged = session.activePlugins.every(
          (pluginId) => sessionApprovalScope(liveSession, pluginId) === sessionApprovalScope(session, pluginId)
        );
        if (liveSession.locale !== session.locale || !activePluginsUnchanged || !approvalScopesUnchanged) {
          return c.json(
            errorBody(
              "Session plugins, locale, or approval scope changed while the world-data plan was prepared",
              { code: "world_data_sync_plan_stale" }
            ),
            409
          );
        }
        return runSyncData(liveSession);
      }
    });
    if (locked instanceof Response) return locked;
    result = locked;
  } catch (err) {
    if (err instanceof WorldDataSyncConflictError) {
      return c.json(
        {
          ...errorBody(err.message),
          code: err.code
        },
        409
      );
    }
    throw err;
  }
  return c.json(publicSyncResult(result));
});
worldDataSyncRoutes.post("/:id/sync-dimensions", async (c) => {
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  const id = c.req.param("id");
  const parsed = await readJsonBody(c);
  if (parsed instanceof Response) return parsed;
  const body = parsed.body;
  const sessionId = body.sessionId;
  if (typeof sessionId !== "string") {
    return c.json(errorBody("sessionId (string) is required"), 400);
  }
  const world = await store.getWorld(id);
  if (!world) {
    return c.json(errorBody("World not found"), 404);
  }
  const session = await store.getSession(sessionId);
  if (!session || session.worldId !== id) {
    return c.json(errorBody("Session not found or world mismatch"), 404);
  }
  const denied = checkSessionOwner(c, session);
  if (denied) return denied;
  const worldsDirs = c.get("worldsDirs");
  const covelHome = c.get("covelHome");
  const syncOptions = (liveSession) => ({
    store,
    sessionId,
    worldId: id,
    worldsDirs,
    covelHome,
    now: (/* @__PURE__ */ new Date()).toISOString(),
    dryRun: false,
    dimensionOnly: true,
    locale: liveSession.locale,
    preflight: {
      activePlugins: liveSession.activePlugins,
      registry: pluginRegistry,
      canExecuteProjection: (pluginId) => hasServerCodeGrant(c.get("rpcApprovalGate"), liveSession, pluginId)
    }
  });
  const prepared = await prepareWorldDataSyncForSession(syncOptions(session));
  let report;
  const runSync = async (liveSession) => {
    if (liveSession.worldId !== id)
      return c.json(errorBody("Session not found or world mismatch"), 404);
    report = await syncWorldDataForSession({
      ...syncOptions(liveSession),
      prepared
    });
    return void 0;
  };
  const sessionLock = c.get("sessionLock");
  if (!sessionLock) {
    return c.json(
      errorBody("Session mutation lock is unavailable", {
        code: "session_lock_unavailable"
      }),
      503
    );
  }
  try {
    const locked = await withLockedSessionMutation({
      c,
      store,
      sessionLock,
      sessionId,
      expectedSession: session,
      allowedStatuses: ["active"],
      mutate: runSync
    });
    if (locked instanceof Response) return locked;
  } catch (err) {
    if (err instanceof DimensionProviderConflictError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[sync-dimensions] failed for session ${sessionId} (world ${id}):`,
      err
    );
    return c.json(
      errorBody(`Dimension sync failed and was rolled back: ${message}`),
      500
    );
  }
  return c.json(okBody({ ...report }));
});
export {
  worldDataSyncRoutes
};
