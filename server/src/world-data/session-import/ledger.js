import { isRecord } from "../../lib/is-record.js";
import { DIMENSION_DATA_NAMESPACE, dimensionRecordSchema } from "@covel/shared";
import { randomUUID } from "node:crypto";
import { canonicalJson, sha256Hex } from "../digest.js";
function stableImportValue(value) {
  if (!isRecord(value)) return value;
  if (typeof value.importedAt === "string" && typeof value.sourceWorldId === "string" && typeof value.sourceId === "string") {
    const { importedAt: _importedAt, ...rest } = value;
    return rest;
  }
  return value;
}
function stableCharacterValue(record) {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = record;
  return rest;
}
function stableLorebookValue(record) {
  const {
    sessionId: _sessionId,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    ...rest
  } = record;
  return rest;
}
function hashImportValue(value) {
  return sha256Hex(canonicalJson(stableImportValue(value)));
}
function ledgerForWrite(options) {
  const { write } = options;
  const key = write.kind === "plugin-data" || write.kind === "media-index" ? write.key : write.kind === "lorebook" ? write.id : write.key;
  return {
    id: randomUUID(),
    sessionId: options.sessionId,
    target: write.target,
    ...(write.kind === "plugin-data" || write.kind === "media-index") && {
      pluginId: write.pluginId,
      namespace: write.namespace
    },
    key,
    sourceWorldId: options.worldId,
    sourceId: write.source.id,
    sourceDigest: write.sourceDigest,
    valueHash: options.valueHash,
    ...write.source.descriptor.schema ? { schemaRef: write.source.descriptor.schema } : {},
    ...write.derivedFrom ? { derivedFrom: write.derivedFrom } : {},
    importedAt: options.now,
    managed: true
  };
}
function valueHashForWrite(options) {
  const { write } = options;
  if (write.kind === "character") {
    return sha256Hex(canonicalJson(stableCharacterValue(write.record)));
  }
  if (write.kind === "lorebook") {
    if (!options.lorebookRecord) {
      throw new Error("missing lorebook record for worldData ledger hash");
    }
    return sha256Hex(
      canonicalJson(stableLorebookValue(options.lorebookRecord))
    );
  }
  if (write.kind === "plugin-data" && write.namespace === DIMENSION_DATA_NAMESPACE) {
    const { lastTrackedSource: _source, ...value } = dimensionRecordSchema.parse(write.value);
    return hashImportValue(value);
  }
  return hashImportValue(write.value);
}
function ledgerKey(ledger) {
  return `${ledger.target}:${ledger.pluginId ?? ""}:${ledger.namespace ?? ""}:${ledger.key ?? ""}`;
}
async function currentHashForLedger(options) {
  const { store, sessionId, ledger } = options;
  if (ledger.pluginId && ledger.namespace && ledger.key) {
    const record = await store.getPluginData(
      sessionId,
      ledger.pluginId,
      ledger.namespace,
      ledger.key
    );
    if (record && ledger.namespace === DIMENSION_DATA_NAMESPACE) {
      const { lastTrackedSource: _source, ...value } = dimensionRecordSchema.parse(record.value);
      return hashImportValue(value);
    }
    return record ? hashImportValue(record.value) : null;
  }
  if (ledger.target === "characters" && ledger.key) {
    const record = (await store.listCharacters(sessionId)).find(
      (character) => character.id === ledger.key
    );
    return record ? sha256Hex(canonicalJson(stableCharacterValue(record))) : null;
  }
  if (ledger.key) {
    const record = (await store.listSessionLorebookEntries(sessionId)).find(
      (entry) => entry.owner.kind === "world" && entry.id === ledger.key
    );
    return record ? sha256Hex(canonicalJson(stableLorebookValue(record))) : null;
  }
  return null;
}
async function deleteLedgerTarget(options) {
  const { store, sessionId, ledger } = options;
  if (ledger.pluginId && ledger.namespace && ledger.key) {
    const existing = await store.getPluginData(
      sessionId,
      ledger.pluginId,
      ledger.namespace,
      ledger.key
    );
    await store.deletePluginData(
      sessionId,
      ledger.pluginId,
      ledger.namespace,
      ledger.key
    );
    const ref = isRecord(existing?.value) && isRecord(existing.value.ref) ? existing.value.ref : void 0;
    const mediaId = typeof ref?.id === "string" ? ref.id : void 0;
    if (mediaId) options.onMediaUnref?.(mediaId);
    return;
  }
  if (ledger.target === "characters" && ledger.key) {
    await store.deleteCharacter(sessionId, ledger.key);
    return;
  }
  if (ledger.key) {
    await store.deleteLorebookEntry(sessionId, { kind: "world" }, ledger.key);
  }
}
function syncConflictForLedger(ledger, reason) {
  return {
    target: ledger.target,
    ...ledger.key ? { key: ledger.key } : {},
    sourceId: ledger.sourceId,
    reason
  };
}
export {
  currentHashForLedger,
  deleteLedgerTarget,
  ledgerForWrite,
  ledgerKey,
  syncConflictForLedger,
  valueHashForWrite
};
