import {
  prepareWorldDataSyncForSession,
  syncWorldDataForSession
} from "./session-import.js";
function worldDataImportNotices(diagnostics) {
  return diagnostics.flatMap(
    (diagnostic) => diagnostic.level === "info" || diagnostic.localeOverlay ? [] : [
      {
        level: diagnostic.level,
        ...diagnostic.sourceId ? { sourceId: diagnostic.sourceId } : {},
        ...diagnostic.code ? { code: diagnostic.code } : {},
        message: diagnostic.message
      }
    ]
  );
}
async function importWorldDataForJoinedPlugins(options) {
  const { session } = options;
  const worldId = session.worldId;
  if (!worldId || options.joined.length === 0) return void 0;
  const ledgers = await options.store.listWorldDataImportLedger(session.id);
  const receivers = options.joined.filter(
    (pluginId) => !ledgers.some(
      (ledger) => ledger.pluginId === pluginId && ledger.sourceWorldId === worldId
    )
  );
  const sync = {
    store: options.store,
    mediaStore: options.mediaStore,
    sessionId: session.id,
    worldId,
    worldsDirs: options.worldsDirs,
    covelHome: options.covelHome,
    now: options.now,
    locale: session.locale,
    preflight: options.preflight,
    receivers
  };
  const prepared = await prepareWorldDataSyncForSession(sync);
  const result = receivers.length > 0 ? await syncWorldDataForSession({ ...sync, prepared }) : void 0;
  const received = new Set(
    prepared.plan.writes.flatMap(
      (write) => "pluginId" in write && receivers.includes(write.pluginId) ? [write.pluginId] : []
    )
  );
  return {
    receivers: receivers.filter((pluginId) => received.has(pluginId)),
    imported: result?.upserted ?? 0,
    conflicts: result?.conflicts.length ?? 0,
    notices: worldDataImportNotices(prepared.diagnostics)
  };
}
export {
  importWorldDataForJoinedPlugins,
  worldDataImportNotices
};
