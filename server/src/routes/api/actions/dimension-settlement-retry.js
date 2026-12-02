import { sessionEventBus } from "../session/session-events.js";
import {
  createWorldModelView,
  pendingDimensionSettlements,
  snapshotUserSettings
} from "@covel/runtime";
import {
  getPluginTrustInfo,
  pluginRuntimeManifests
} from "@covel/plugin-loader";
import {
  sessionWorldContextV1
} from "@covel/shared";
import { loadSessionPluginUserSettings } from "../plugin-user-settings.js";
import { resolveMediaImageFlow } from "../media-image-flow.js";
import { withSettledSessionLock } from "../plugin-rpc/settled-request.js";
import { createPluginRpcRuntimeTurnRunner } from "../plugin-rpc/runtime-turn.js";
import { sessionApprovalScope } from "../session/session-guard.js";
import { runnablePluginIds } from "../session/plugins.js";
import { buildTurnExecutorDeps } from "../turn-execution-deps.js";
async function retryPendingDimensionSettlements(c, args) {
  const { session, signal } = args;
  const sessionId = session.id;
  if (session.status !== "active" || session.phase !== "playing") return;
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  try {
    const activeRuntimes = await withSettledSessionLock(
      c,
      sessionId,
      async () => {
        const live = await store.getSession(sessionId);
        pluginRegistry.syncSessionActivations(
          sessionId,
          live?.activePlugins ?? []
        );
        return pluginRegistry.getActiveRuntimes(sessionId);
      },
      void 0,
      signal
    );
    const pending = await pendingDimensionSettlements({
      store,
      sessionId,
      runtimes: activeRuntimes
    });
    if (!pending || pending.receipts.length === 0) return;
    const { providerPluginId } = pending;
    if (getPluginTrustInfo(
      providerPluginId,
      pluginRegistry.get(providerPluginId)?.source
    ).source === "community")
      return;
    const extensionHost = c.get("pluginExtensions");
    if (!extensionHost) return;
    const runnable = runnablePluginIds(session.activePlugins, pluginRegistry);
    const context = await extensionHost.createExecution({
      sessionId,
      locale: session.locale,
      signal: c.req.raw.signal,
      runtimeIdentities: [...pluginRegistry.getAll()].flatMap(
        ([pluginId, entry]) => runnable.includes(pluginId) ? pluginRuntimeManifests(entry).map((parsed) => parsed.manifest) : []
      ),
      world: await createWorldModelView(store, sessionId),
      readPluginData: (pluginId, namespace) => store.listPluginData(sessionId, pluginId, namespace)
    }).run(sessionWorldContextV1, {});
    const trackerRuntimeId = context?.dimensionRecovery?.trackerRuntimeId;
    if (!trackerRuntimeId || context.dimensionProviderPluginId !== providerPluginId)
      return;
    const eventBus = c.get("eventBus");
    const sessionLock = c.get("sessionLock");
    const hookPipeline = c.get("hookPipeline");
    const runner = createPluginRpcRuntimeTurnRunner({
      memorySystem: c.get("memorySystem"),
      resolveImageFlowRuntimeIds: async () => (await resolveMediaImageFlow(
        store,
        c.get("pluginExtensions"),
        sessionId
      ))?.assetRuntimeIds,
      withSettledLock: (fn, waitBudget) => withSettledSessionLock(c, sessionId, fn, waitBudget, signal),
      withSnapshot: (fn, beforeCapture) => c.get("withPluginSnapshot")?.(sessionId, fn, beforeCapture) ?? sessionLock.withLock(sessionId, async () => beforeCapture?.()).then(fn),
      pluginRegistry,
      store,
      eventBus: sessionEventBus(eventBus, session),
      sessionLock,
      sessionId,
      session,
      activeRuntimes,
      approvalScopes: new Map(
        activeRuntimes.map((runtime) => [
          runtime.pluginId,
          sessionApprovalScope(session, runtime.pluginId)
        ])
      ),
      deps: buildTurnExecutorDeps(c),
      ...hookPipeline ? { hookPipeline } : {}
    });
    const userSettings = await loadSessionPluginUserSettings(
      store,
      session,
      args.playerSettings
    );
    for (const receipt of pending.receipts) {
      if (signal?.aborted) return;
      const [source] = await store.queryTurnResults(sessionId, {
        turnId: receipt.sourceTurnId,
        limit: 1
      });
      if (source?.commitStatus !== "committed") continue;
      const summary = await runner.runManualTurn({
        turnId: crypto.randomUUID(),
        runtimeId: trackerRuntimeId,
        retrySeedResults: Array.isArray(source.runtimeResults) ? source.runtimeResults : [],
        sourceTurnId: receipt.sourceTurnId,
        ...signal ? { executionSignal: signal } : {},
        ...userSettings ? { userSettings: snapshotUserSettings(userSettings) } : {}
      });
      const failed = summary.runtimeResults.find(
        (result) => result.status === "failed"
      );
      console.warn(
        `[dimension-settlement] retried turn ${receipt.source.turnNumber} of session ${sessionId} before the next turn: ` + (failed ? `failed (${failed.error ?? "runtime failed"})` : summary.commit.committed ? "done" : "not committed")
      );
    }
  } catch (error) {
    if (signal?.aborted) return;
    console.warn(
      `[dimension-settlement] automatic retry in session ${sessionId} failed: ` + (error instanceof Error ? error.stack ?? error.message : String(error))
    );
  }
}
export {
  retryPendingDimensionSettlements
};
