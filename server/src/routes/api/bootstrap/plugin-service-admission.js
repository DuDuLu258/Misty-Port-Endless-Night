import { AsyncLocalStorage } from "node:async_hooks";
import {
  sessionApprovalScope,
  sessionIncarnationIdentity
} from "../session/session-guard.js";
import { runnablePluginIds } from "../session/plugins.js";
function createPluginServiceAdmission(args) {
  const executions = new AsyncLocalStorage();
  const activeIds = (session) => executions.getStore() ? args.registry.getActivePlugins(session.id) : runnablePluginIds(session.activePlugins, args.registry);
  async function ensure(sessionId, pluginId) {
    const live = await args.store.getSession(sessionId);
    if (!live) throw new Error("Plugin service session is unavailable");
    return admit(live, pluginId);
  }
  async function admit(live, pluginId, active = activeIds(live)) {
    const sessionId = live.id;
    const captured = executions.getStore();
    if (captured && (captured.id !== sessionId || sessionIncarnationIdentity(captured) !== sessionIncarnationIdentity(live) || sessionApprovalScope(captured, pluginId) !== sessionApprovalScope(live, pluginId)))
      throw new Error("Plugin service execution authority was revoked");
    if (!active.includes(pluginId))
      throw new Error(`Plugin is not active: ${pluginId}`);
    await args.ensurePluginEntry(pluginId, sessionId);
    return sessionIncarnationIdentity(live);
  }
  return {
    /** Invoke only while the host holds the session lock for artifact capture. */
    async capture(sessionId) {
      const parent = executions.getStore();
      if (parent) {
        if (parent.id !== sessionId)
          throw new Error("Plugin service snapshot belongs to another session");
        return { run: (fn) => fn() };
      }
      const session = await args.store.getSession(sessionId);
      if (!session) throw new Error("Plugin service session is unavailable");
      const captured = structuredClone(session);
      return { run: (fn) => executions.run(captured, fn) };
    },
    admission: {
      ensure,
      async list(sessionId) {
        const session = await args.store.getSession(sessionId);
        if (!session) return [];
        const admitted = [];
        const active = activeIds(session);
        for (const pluginId of active) {
          if (args.isEntryRetryDeferred?.(pluginId)) continue;
          try {
            await admit(session, pluginId, active);
            admitted.push(pluginId);
          } catch {
          }
        }
        return admitted;
      }
    }
  };
}
export {
  createPluginServiceAdmission
};
