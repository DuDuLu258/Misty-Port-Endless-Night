import {
  createDefaultToolRegistry,
  buildSessionCharacterWriteTools
} from "@covel/tools";
import { createToolExecutor } from "@covel/runtime";
import { createDefaultToolApprovalPipeline } from "@covel/approval";
async function setupPluginTools(params) {
  const { store, eventDirectory } = params;
  const tools = createDefaultToolRegistry({ store, eventDirectory });
  const sessionToolOverrides = /* @__PURE__ */ new Map();
  const SESSION_OVERRIDABLE_TOOLS = /* @__PURE__ */ new Set([
    "create-character",
    "update-character",
    "sync-characters"
  ]);
  async function prepareToolsForSession(sessionId) {
    const value = await store.getCharacterSchema(sessionId);
    if (!value) {
      sessionToolOverrides.delete(sessionId);
      return;
    }
    const overrides = /* @__PURE__ */ new Map();
    for (const t of buildSessionCharacterWriteTools(store, value)) {
      overrides.set(t.name, t);
    }
    sessionToolOverrides.set(sessionId, overrides);
  }
  function clearSessionToolOverrides(sessionId) {
    sessionToolOverrides.delete(sessionId);
  }
  const approval = createDefaultToolApprovalPipeline();
  const toolExecutor = createToolExecutor({
    findTool: (name, context) => {
      if (SESSION_OVERRIDABLE_TOOLS.has(name)) {
        const override = sessionToolOverrides.get(context.sessionId)?.get(name);
        if (override) return override;
      }
      return tools.find(name, context.pluginId);
    },
    store,
    approval,
    getToolSource: (name) => tools.source(name)
  });
  return {
    tools,
    toolExecutor,
    prepareToolsForSession,
    clearSessionToolOverrides
  };
}
export {
  setupPluginTools
};
