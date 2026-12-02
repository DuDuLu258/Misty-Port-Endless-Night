import { Hono } from "hono";
import { z } from "zod";
import {
  MAX_PLUGIN_DATA_VALUE_BYTES,
  pluginDataSizeBytes,
  reservedPluginDataNamespaceError
} from "@covel/shared";
import { errorBody, okBody, readJsonBody } from "../../api-error.js";
import { buildPluginDataIndex } from "./discovery.js";
import {
  isPublicPluginDataRecord,
  publicPluginDataValue
} from "./plugin-rpc/runtime-job-public.js";
import { resolveSessionParam } from "./session/session-guard.js";
import { runnablePluginIds } from "./session/plugins.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
const pluginDataRoutes = new Hono();
function validatePluginAccess(registry, pluginId, requireActive, activePluginIds = []) {
  const entry = registry.get(pluginId);
  if (!entry) {
    return { error: `Unknown plugin: ${pluginId}`, status: 404 };
  }
  if (requireActive && !activePluginIds.includes(pluginId)) {
    return {
      error: `Plugin "${pluginId}" is not active in this session`,
      status: 403
    };
  }
  return null;
}
function publicItem(record) {
  return {
    namespace: record.namespace,
    key: record.key,
    value: publicPluginDataValue(record),
    updatedAt: record.updatedAt
  };
}
async function resolvePluginRead(c) {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const pluginId = c.req.param("pluginId") ?? "";
  const accessErr = validatePluginAccess(
    c.get("pluginRegistry"),
    pluginId,
    false
  );
  if (accessErr) return c.json(errorBody(accessErr.error), accessErr.status);
  return { store: c.get("store"), sessionId: guard.session.id, pluginId };
}
function withPluginWrite(c, session, pluginId, mutate) {
  const registry = c.get("pluginRegistry");
  return withLockedSessionMutation({
    c,
    store: c.get("store"),
    sessionLock: c.get("sessionLock"),
    sessionId: session.id,
    expectedSession: session,
    allowedStatuses: ["active"],
    mutate: async (live) => {
      const accessErr = validatePluginAccess(
        registry,
        pluginId,
        true,
        runnablePluginIds(live.activePlugins, registry)
      );
      if (accessErr)
        return c.json(errorBody(accessErr.error), accessErr.status);
      return mutate();
    }
  });
}
pluginDataRoutes.get("/:id/plugin-data", async (c) => {
  const store = c.get("store");
  const registry = c.get("pluginRegistry");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const active = new Set(
    runnablePluginIds(guard.session.activePlugins, registry)
  );
  const records = await store.listPluginDataSessionScope(sessionId);
  return c.json({
    items: records.filter((r) => active.has(r.pluginId) && isPublicPluginDataRecord(r)).map((r) => ({
      pluginId: r.pluginId,
      ...publicItem(r)
    }))
  });
});
pluginDataRoutes.get("/:id/plugin-data/:pluginId/_index", async (c) => {
  const read = await resolvePluginRead(c);
  if (read instanceof Response) return read;
  const { store, sessionId, pluginId } = read;
  const records = await store.listPluginData(sessionId, pluginId);
  return c.json({
    sessionId,
    pluginId,
    namespaces: buildPluginDataIndex(records.filter(isPublicPluginDataRecord))
  });
});
pluginDataRoutes.get("/:id/plugin-data/:pluginId/:namespace", async (c) => {
  const read = await resolvePluginRead(c);
  if (read instanceof Response) return read;
  const { store, sessionId, pluginId } = read;
  const namespace = c.req.param("namespace");
  const records = await store.listPluginData(sessionId, pluginId, namespace);
  return c.json({
    items: records.filter(isPublicPluginDataRecord).map(publicItem)
  });
});
pluginDataRoutes.get(
  "/:id/plugin-data/:pluginId/:namespace/:key",
  async (c) => {
    const read = await resolvePluginRead(c);
    if (read instanceof Response) return read;
    const { store, sessionId, pluginId } = read;
    const namespace = c.req.param("namespace");
    const key = c.req.param("key");
    const record = await store.getPluginData(
      sessionId,
      pluginId,
      namespace,
      key
    );
    if (!record || !isPublicPluginDataRecord(record)) {
      return c.json(errorBody("Not found"), 404);
    }
    return c.json(publicItem(record));
  }
);
pluginDataRoutes.put(
  "/:id/plugin-data/:pluginId/:namespace/:key",
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const pluginId = c.req.param("pluginId");
    const namespace = c.req.param("namespace");
    const key = c.req.param("key");
    const reservedErr = reservedPluginDataNamespaceError(namespace);
    if (reservedErr) return c.json(errorBody(reservedErr), 403);
    const jsonBody = await readJsonBody(c);
    if (jsonBody instanceof Response) return jsonBody;
    const raw = jsonBody.body;
    const bodySchema = z.object({ value: z.unknown().optional() });
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(errorBody("Invalid body: value field is required"), 400);
    }
    if (parsed.data.value === void 0) {
      return c.json(errorBody("Invalid body: value field is required"), 400);
    }
    const bytes = pluginDataSizeBytes(parsed.data.value);
    if (bytes > MAX_PLUGIN_DATA_VALUE_BYTES) {
      return c.json(
        errorBody(
          `Value too large: ${bytes} bytes, over the ${MAX_PLUGIN_DATA_VALUE_BYTES}-byte limit for one plugin-data value`
        ),
        413
      );
    }
    const body = parsed.data;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    return withPluginWrite(c, guard.session, pluginId, async () => {
      await store.setPluginData({
        id: crypto.randomUUID(),
        sessionId,
        pluginId,
        namespace,
        key,
        value: body.value,
        createdAt: now,
        updatedAt: now
      });
      return c.json(okBody({ namespace, key }));
    });
  }
);
pluginDataRoutes.delete(
  "/:id/plugin-data/:pluginId/:namespace/:key",
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const pluginId = c.req.param("pluginId");
    const namespace = c.req.param("namespace");
    const key = c.req.param("key");
    const reservedErr = reservedPluginDataNamespaceError(namespace);
    if (reservedErr) return c.json(errorBody(reservedErr), 403);
    return withPluginWrite(c, guard.session, pluginId, async () => {
      await store.deletePluginData(sessionId, pluginId, namespace, key);
      return c.json(okBody());
    });
  }
);
pluginDataRoutes.get("/:id/plugin-data/:pluginId", async (c) => {
  const read = await resolvePluginRead(c);
  if (read instanceof Response) return read;
  const { store, sessionId, pluginId } = read;
  const records = await store.listPluginData(sessionId, pluginId);
  return c.json({
    items: records.filter(isPublicPluginDataRecord).map(publicItem)
  });
});
export {
  pluginDataRoutes
};
