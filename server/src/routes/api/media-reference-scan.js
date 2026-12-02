import { collectMediaRefIds } from "@covel/shared";
const DEFAULT_SCAN_LIMIT_PER_SESSION = 1e3;
const SCAN_PAGE_SIZE = 100;
const SESSION_BATCH_SIZE = 50;
const LARGE_SESSION_INSTALL = 100;
async function scanSessionMediaIds(store, sessionId, maxRows = DEFAULT_SCAN_LIMIT_PER_SESSION) {
  const pageSize = Math.max(1, Math.min(SCAN_PAGE_SIZE, maxRows));
  const ids = /* @__PURE__ */ new Set();
  let rowCount = 0;
  const scanRows = (rows) => {
    rowCount += rows.length;
    if (rowCount > maxRows) return false;
    collectMediaRefIds(rows, ids);
    return true;
  };
  const scanPaged = async (loader) => {
    for (let offset = 0; ; offset += pageSize) {
      const rows = await loader({ limit: pageSize, offset });
      if (!scanRows(rows)) return false;
      if (rows.length < pageSize) return true;
    }
  };
  const complete = await scanPaged(
    (pagination) => store.listMessages(sessionId, pagination)
  ) && await scanPaged(
    (pagination) => store.listPluginDataSessionScope(sessionId, pagination)
  ) && await scanPaged(
    (pagination) => store.listRuntimeOutputs(sessionId, pagination)
  ) && await scanPaged(
    (pagination) => store.listTraceEvents(sessionId, pagination)
  ) && scanRows(await store.listSnapshots(sessionId)) && // Each turn row embeds that execution's full runtime results.
  scanRows(await store.listTurnResults(sessionId));
  return { ids, complete, rowCount };
}
async function scanMediaReferences(store, mediaStore, options = {}) {
  const usedBy = /* @__PURE__ */ new Map();
  const heldIds = /* @__PURE__ */ new Set();
  const sessions = await store.listSessions();
  const liveSessionIds = new Set(sessions.map((session) => session.id));
  const assets = await mediaStore.listAssets();
  const use = (mediaId, sessionId) => {
    let users = usedBy.get(mediaId);
    if (!users) {
      users = /* @__PURE__ */ new Set();
      usedBy.set(mediaId, users);
    }
    users.add(sessionId);
  };
  const claim = (mediaId, holder) => {
    if (liveSessionIds.has(holder)) use(mediaId, holder);
    else heldIds.add(mediaId);
  };
  for (const asset of assets) {
    if (asset.ownerSessionId) claim(asset.id, asset.ownerSessionId);
  }
  for (const ref of await mediaStore.listRefs()) {
    claim(ref.mediaId, ref.sessionId);
  }
  const maxRowsPerSession = options.maxScanRowsPerSession ?? DEFAULT_SCAN_LIMIT_PER_SESSION;
  const totalSessions = sessions.length;
  const shouldBatch = totalSessions > LARGE_SESSION_INSTALL;
  let scannedSessions = 0;
  const result = (exceeded) => ({
    assets,
    sessions,
    usedBy,
    heldIds,
    scannedSessions,
    limitExceeded: exceeded !== void 0,
    ...exceeded ? {
      limitExceededSessionId: exceeded.sessionId,
      limitExceededRowCount: exceeded.rowCount
    } : {}
  });
  for (let batchStart = 0; batchStart < totalSessions; batchStart += SESSION_BATCH_SIZE) {
    const batch = sessions.slice(batchStart, batchStart + SESSION_BATCH_SIZE);
    for (const session of batch) {
      const scanned = await scanSessionMediaIds(
        store,
        session.id,
        maxRowsPerSession
      );
      for (const id of scanned.ids) use(id, session.id);
      if (!scanned.complete) {
        return result({ sessionId: session.id, rowCount: scanned.rowCount });
      }
      scannedSessions += 1;
    }
    if (shouldBatch) {
      console.info(
        `[media-scan] scanned ${scannedSessions}/${totalSessions} sessions`
      );
    }
  }
  return result();
}
export {
  DEFAULT_SCAN_LIMIT_PER_SESSION,
  scanMediaReferences,
  scanSessionMediaIds
};
