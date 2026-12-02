import { buildSessionSnapshot, createWorldModelView } from "@covel/runtime";
import { pluginRuntimeManifests } from "@covel/plugin-loader";
import { sessionWorldContextV1 } from "@covel/shared";
import { errorBody } from "../../../api-error.js";
import {
  resolveSessionParam,
  SESSION_NOT_FOUND_CODE
} from "./session-guard.js";
import { buildSnapshotPluginList, runnablePluginIds } from "./plugins.js";
import { getSessionExecutionStatus } from "../actions/execution-recovery.js";
import { readWugangChoices } from "../../../wugang-guidance.js";
function registerSessionViewRoute(routes) {
  routes.get("/:id/view", async (c) => {
    const store = c.get("store");
    const pluginRegistry = c.get("pluginRegistry");
    const id = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const eventCursor = c.get("eventBus").headCursor(id);
    const execution = await getSessionExecutionStatus(
      store,
      id,
      c.get("sessionLock")
    );
    const snapshot = await buildSessionSnapshot(store, id);
    if (!snapshot) {
      return c.json(
        errorBody(`Session not found: ${id}`, {
          code: SESSION_NOT_FOUND_CODE
        }),
        404
      );
    }
    const currentSession = await store.getSession(id);
    if (!currentSession) {
      return c.json(
        errorBody(`Session not found: ${id}`, {
          code: SESSION_NOT_FOUND_CODE
        }),
        404
      );
    }
    const runnable = runnablePluginIds(
      currentSession.activePlugins,
      pluginRegistry
    );
    const extensionHost = c.get("pluginExtensions");
    const providerRunning = snapshot.dimensionProviderPluginId !== void 0 && runnable.includes(snapshot.dimensionProviderPluginId);
    const context = providerRunning && extensionHost ? await extensionHost.createExecution({
      sessionId: id,
      locale: currentSession.locale,
      signal: c.req.raw.signal,
      runtimeIdentities: [...pluginRegistry.getAll()].flatMap(
        ([pluginId, entry]) => runnable.includes(pluginId) ? pluginRuntimeManifests(entry).map(
          (parsed) => parsed.manifest
        ) : []
      ),
      world: await createWorldModelView(store, id),
      readPluginData: (pluginId, namespace) => store.listPluginData(id, pluginId, namespace)
    }).run(sessionWorldContextV1, {}) : void 0;
    if (providerRunning && context?.dimensionProviderPluginId !== snapshot.dimensionProviderPluginId)
      throw new Error("Authoritative dimension context unavailable");
    const view = {
      ...snapshot,
      ...context?.dimensionRecovery ? { dimensionRecovery: context.dimensionRecovery } : {},
      execution,
      eventCursor,
      plugins: buildSnapshotPluginList(pluginRegistry, new Set(runnable))
    };
    return c.json({
      ...view,
      characterSchema: await store.getCharacterSchema(id)
    });
  });
  routes.get("/:id/investigation-guidance", async (c) => {
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    return c.json({
      choices: await readWugangChoices(c.get("store"), guard.session)
    });
  });
}
export {
  registerSessionViewRoute
};
