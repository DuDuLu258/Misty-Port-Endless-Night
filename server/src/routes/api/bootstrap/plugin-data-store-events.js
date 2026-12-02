import { sessionEventBus } from "../session/session-events.js";
import {
  isPublicPluginDataRecord,
  publicPluginDataValue
} from "../plugin-rpc/runtime-job-public.js";
function publicChanges(pluginId, changes) {
  const visible = [];
  for (const change of changes) {
    if (!isPublicPluginDataRecord({ pluginId, namespace: change.namespace }))
      continue;
    if (change.operation === "delete") {
      visible.push(change);
      continue;
    }
    try {
      visible.push({ ...change, value: publicPluginDataValue(change) });
    } catch {
    }
  }
  return visible;
}
function emitPluginDataChangedEvent(eventBus, pluginId, sessionId, rawChanges) {
  if (!eventBus) return;
  const changes = publicChanges(pluginId, rawChanges);
  if (changes.length === 0) return;
  eventBus.emit({
    id: crypto.randomUUID(),
    type: "event",
    topic: "plugin",
    payload: {
      _subType: "plugin-data.changed",
      pluginId,
      // The whole payload: the client writes each change into its copy of
      // the plugin's data and reads nothing back, so a change carries the
      // row's public value and no other field.
      changes
    },
    sessionId,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  });
}
function wrapStoreWithPluginDataEvents(baseStore, eventBus) {
  return wrapStore(baseStore, eventBus);
}
function wrapStore(baseStore, eventBus, transaction = false) {
  const audiences = transaction ? /* @__PURE__ */ new Map() : void 0;
  const readAudience = async (sessionId) => {
    const session = await baseStore.getSession(sessionId);
    if (!session) return void 0;
    return sessionEventBus(eventBus, session);
  };
  const capture = (sessionId) => {
    if (!audiences) return readAudience(sessionId);
    let pending = audiences.get(sessionId);
    if (!pending) {
      pending = readAudience(sessionId);
      audiences.set(sessionId, pending);
    }
    return pending;
  };
  return new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === "compareAndSetPluginData") {
        return async (record, expectedUpdatedAt) => {
          const scopedBus = isPublicPluginDataRecord(record) ? await capture(record.sessionId) : void 0;
          const swapped = await target.compareAndSetPluginData(
            record,
            expectedUpdatedAt
          );
          if (swapped)
            emitPluginDataChangedEvent(
              scopedBus,
              record.pluginId,
              record.sessionId,
              [
                {
                  namespace: record.namespace,
                  key: record.key,
                  value: record.value,
                  operation: "set"
                }
              ]
            );
          return swapped;
        };
      }
      if (prop === "compareAndSetPluginDataBatch") {
        return async (sessionId, pluginId, entries) => {
          const scopedBus = entries.some(
            (entry) => isPublicPluginDataRecord({ pluginId, namespace: entry.namespace })
          ) ? await capture(sessionId) : void 0;
          const swapped = await target.compareAndSetPluginDataBatch(
            sessionId,
            pluginId,
            entries
          );
          if (swapped)
            emitPluginDataChangedEvent(
              scopedBus,
              pluginId,
              sessionId,
              entries.map((entry) => ({
                namespace: entry.namespace,
                key: entry.key,
                value: entry.value,
                operation: "set"
              }))
            );
          return swapped;
        };
      }
      if (prop === "setPluginData") {
        return async (record) => {
          const scopedBus = isPublicPluginDataRecord(record) ? await capture(record.sessionId) : void 0;
          await target.setPluginData(record);
          emitPluginDataChangedEvent(
            scopedBus,
            record.pluginId,
            record.sessionId,
            [
              {
                namespace: record.namespace,
                key: record.key,
                value: record.value,
                operation: "set"
              }
            ]
          );
        };
      }
      if (prop === "setPluginDataBatch") {
        return async (records) => {
          const audiences2 = /* @__PURE__ */ new Map();
          for (const record of records) {
            if (isPublicPluginDataRecord(record) && !audiences2.has(record.sessionId))
              audiences2.set(record.sessionId, await capture(record.sessionId));
          }
          await target.setPluginDataBatch(records);
          const byPlugin = /* @__PURE__ */ new Map();
          for (const r of records) {
            const group = JSON.stringify([r.sessionId, r.pluginId]);
            let entry = byPlugin.get(group);
            if (!entry) {
              entry = {
                sessionId: r.sessionId,
                pluginId: r.pluginId,
                changes: []
              };
              byPlugin.set(group, entry);
            }
            entry.changes.push({
              namespace: r.namespace,
              key: r.key,
              value: r.value,
              operation: "set"
            });
          }
          for (const { pluginId, sessionId, changes } of byPlugin.values()) {
            emitPluginDataChangedEvent(
              audiences2.get(sessionId),
              pluginId,
              sessionId,
              changes
            );
          }
        };
      }
      if (prop === "withTransaction") {
        if (typeof target.withTransaction !== "function") {
          return target.withTransaction;
        }
        return async (fn) => {
          const buffered = [];
          const bufferingBus = {
            ...eventBus,
            emit: (message) => {
              buffered.push(message);
            }
          };
          const result = await target.withTransaction(
            (tx) => fn(
              wrapStore(
                tx,
                bufferingBus,
                true
              )
            )
          );
          for (const message of buffered) eventBus.emit(message);
          return result;
        };
      }
      if (prop === "savepoint") {
        const savepoint = target.savepoint;
        if (typeof savepoint !== "function") return savepoint;
        return async (fn) => {
          const buffered = [];
          const bufferingBus = {
            ...eventBus,
            emit: (message) => {
              buffered.push(message);
            }
          };
          const result = await savepoint.call(
            target,
            (sp) => fn(
              wrapStore(
                sp,
                bufferingBus,
                true
              )
            )
          );
          for (const message of buffered) eventBus.emit(message);
          return result;
        };
      }
      if (prop === "deletePluginData") {
        return async (sessionId, pluginId, namespace, key) => {
          const scopedBus = isPublicPluginDataRecord({ pluginId, namespace }) ? await capture(sessionId) : void 0;
          await target.deletePluginData(sessionId, pluginId, namespace, key);
          emitPluginDataChangedEvent(scopedBus, pluginId, sessionId, [
            {
              namespace,
              key,
              value: null,
              operation: "delete"
            }
          ]);
        };
      }
      return Reflect.get(target, prop, receiver);
    }
  });
}
export {
  wrapStoreWithPluginDataEvents
};
