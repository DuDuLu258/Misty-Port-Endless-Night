const DRAIN_PHASE_TIMEOUT_MS = 2e3;
const MEMORY_DRAIN_TIMEOUT_MS = 5e3;
async function drainPhase(name, run, timeoutMs = DRAIN_PHASE_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("drain timed out")), timeoutMs);
  });
  try {
    await Promise.race([Promise.resolve().then(run), timeout]);
    return true;
  } catch {
    console.warn(`[shutdown] drain phase "${name}" failed or timed out`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
function createServerResourceDrain(resources) {
  let closing;
  async function drain() {
    const api = resources.api;
    const applicationWork = resources.applicationWork ?? api?.applicationWork;
    const producers = [
      ...applicationWork ? [() => applicationWork.close()] : [],
      ...resources.worldWatchers.map((watcher) => () => watcher.stop()),
      ...api ? [
        () => api.runtimeJobWorker.close(),
        () => api.closeTools(),
        () => api.startupMaintenance
      ] : []
    ];
    if (!await drainPhase(
      "close application and background work",
      () => Promise.all(producers.map((stop) => Promise.resolve().then(stop)))
    ))
      return;
    const memoryDrained = await drainPhase(
      "flush memory background tasks",
      async () => {
        const result = await api?.memorySystem?.drain();
        if (result && result.rejected > 0) {
          console.warn(
            `[shutdown] ${result.rejected} memory background task(s) failed while draining`
          );
        }
      },
      MEMORY_DRAIN_TIMEOUT_MS
    );
    const pending = api?.memorySystem?.pendingTaskCount() ?? 0;
    if (pending > 0) {
      console.warn(
        `[shutdown] ${pending} memory background task(s) still pending; leaving dependencies open for process exit`
      );
    }
    if (!memoryDrained || pending > 0) return;
    if (api && !await drainPhase(
      "close plugin entries",
      () => api.closePluginEntries()
    ))
      return;
    if (api && !await drainPhase("close event bus", () => api.eventBus.close()))
      return;
    if (resources.mediaStore?.close) {
      await drainPhase(
        "close media store",
        () => resources.mediaStore.close()
      );
    }
    if (resources.store)
      await drainPhase("close data store", () => resources.store.close());
    if (resources.lockSql)
      await drainPhase(
        "close pg lock pool",
        () => resources.lockSql.end({ timeout: 1 })
      );
    if (resources.ingestLockSql)
      await drainPhase(
        "close pg ingest lock pool",
        () => resources.ingestLockSql.end({ timeout: 1 })
      );
  }
  return () => {
    closing ??= Promise.resolve().then(drain);
    return closing;
  };
}
export {
  createServerResourceDrain
};
