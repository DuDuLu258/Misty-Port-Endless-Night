import {
  activeDimensionProvider,
  appendDimensionPlan
} from "./session-import/dimensions.js";
import {
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  dimensionRecordSchema,
  dimensionSettlementReceiptSchema,
  dimensionsJsonEqual
} from "@covel/shared";
import {
  portableCharacterSources,
  portableContractSources
} from "./portable-contract-data.js";
import {
  conventionCollisionDiagnostics,
  conventionCollisions,
  conventionsOfPlugins,
  worldHasData
} from "./conventions.js";
import {
  descriptorSourcePaths,
  loadWorldDataDescriptor
} from "./descriptor.js";
import {
  finalizeWorldDataMediaRefs,
  materializeMediaIndexWrites,
  releaseUnusedSessionMediaRefs,
  releaseWorldDataMediaRefs
} from "./session-import/media-handling.js";
import { buildImportPlan } from "./session-import/planning.js";
import {
  currentHashForLedger,
  deleteLedgerTarget,
  ledgerKey,
  syncConflictForLedger
} from "./session-import/ledger.js";
import { readWorldManifest, resolveWorldRoot } from "./session-import/utils.js";
import { writeImportPlan } from "./session-import/writes.js";
import { writeKey } from "./session-import/identity.js";
function deferredProjectionLedgerKey(ledger) {
  const projection = ledger.derivedFrom?.find(
    (item) => item.startsWith("projection:")
  );
  const output = ledger.derivedFrom?.find((item) => item.startsWith("output:"));
  if (!projection || !output) return null;
  return `${ledger.sourceId}\0${projection.slice("projection:".length)}\0${output.slice("output:".length)}`;
}
function conventionsFor(deps) {
  return deps?.registry ? conventionsOfPlugins(deps.registry, deps.activePlugins) : void 0;
}
async function collisionsFor(worldRoot, manifest, deps) {
  if (!deps?.registry) return [];
  return conventionCollisionDiagnostics(
    worldRoot,
    conventionCollisions(deps.registry, deps.activePlugins),
    await descriptorSourcePaths(worldRoot, manifest.worldData)
  );
}
function recordContent(world) {
  return {
    dimensions: world?.metadata?.dimensions,
    characterSchema: world?.metadata?.characterSchema,
    contractData: world?.metadata?.contractData,
    characters: world?.metadata?.embeddedCharacters
  };
}
async function prepareWorldDataImportForSession(options) {
  if (!options.worldId) return { imported: false, diagnostics: [] };
  activeDimensionProvider(options.preflight);
  const record = recordContent(options.world);
  const worldRoot = options.worldsDirs?.length ? await resolveWorldRoot(options.worldId, options.worldsDirs) : null;
  const manifest = worldRoot ? await readWorldManifest(worldRoot) : null;
  const collisions = worldRoot && manifest ? await collisionsFor(worldRoot, manifest, options.preflight) : [];
  if (!worldRoot || !manifest || !await worldHasData(
    worldRoot,
    manifest.worldData,
    conventionsFor(options.preflight)
  )) {
    const sources = [
      ...portableContractSources(record.contractData),
      ...portableCharacterSources(record.characters)
    ];
    if (record.contractData === void 0 && record.dimensions === void 0 && record.characters === void 0)
      return { imported: false, diagnostics: collisions };
    const basePlan2 = await buildImportPlan({
      sessionId: options.sessionId,
      worldId: options.worldId,
      sources,
      characterSchema: record.characterSchema,
      dimensions: record.dimensions,
      deps: options.preflight,
      now: options.now,
      locale: options.locale
    });
    const plan2 = appendDimensionPlan(
      basePlan2,
      record.dimensions,
      options.preflight,
      options.locale
    );
    return {
      imported: true,
      portableOnly: true,
      diagnostics: [...collisions, ...plan2.diagnostics, ...plan2.mergeEvents],
      plan: plan2,
      mediaRefs: []
    };
  }
  const descriptor = await loadWorldDataDescriptor({
    worldRoot,
    worldId: options.worldId,
    worldDataPath: manifest.worldData,
    covelHome: options.covelHome,
    conventions: conventionsFor(options.preflight)
  });
  const descriptorErrors = descriptor.diagnostics.filter(
    (diagnostic) => diagnostic.level === "error"
  );
  if (descriptorErrors.length > 0) {
    throw new Error(
      `invalid worldData descriptor for "${options.worldId}": ${descriptorErrors.map((diagnostic) => diagnostic.message).join("; ")}`
    );
  }
  const basePlan = await buildImportPlan({
    sessionId: options.sessionId,
    worldId: options.worldId,
    sources: descriptor.sources,
    characterSchema: record.characterSchema,
    dimensions: record.dimensions,
    deps: options.preflight,
    now: options.now,
    locale: options.locale
  });
  const plan = appendDimensionPlan(
    basePlan,
    record.dimensions,
    options.preflight,
    options.locale
  );
  const mediaRefs = [];
  let materializedWrites = plan.writes;
  if (options.mediaStore) {
    const materialized = await materializeMediaIndexWrites({
      mediaStore: options.mediaStore,
      sessionId: options.sessionId,
      writes: plan.writes
    });
    mediaRefs.push(...materialized.mediaRefs);
    materializedWrites = materialized.writes;
  }
  return {
    imported: true,
    diagnostics: [
      ...collisions,
      ...descriptor.diagnostics,
      ...plan.diagnostics,
      ...plan.mergeEvents
    ],
    plan: {
      ...plan,
      writes: materializedWrites
    },
    mediaRefs
  };
}
async function applyPreparedWorldDataImportForSession(options) {
  if (!options.prepared.imported || !options.worldId) {
    return {
      imported: false,
      diagnostics: options.prepared.diagnostics,
      planned: 0,
      written: 0,
      skipped: 0,
      mediaRefs: []
    };
  }
  const mediaRefs = [...options.prepared.mediaRefs];
  let result;
  try {
    result = await writeImportPlan({
      store: options.store,
      mediaStore: options.mediaStore,
      sessionId: options.sessionId,
      worldId: options.worldId,
      now: options.now,
      plan: options.prepared.plan,
      deferMediaFinalize: true
    });
    mediaRefs.push(...result.mediaRefs);
  } catch (error) {
    await releaseWorldDataMediaRefs({
      mediaStore: options.mediaStore,
      refs: mediaRefs
    });
    throw error;
  }
  if (!options.deferMediaFinalize) {
    await finalizeWorldDataMediaRefs({
      mediaStore: options.mediaStore,
      refs: mediaRefs
    });
  }
  return {
    imported: true,
    diagnostics: options.prepared.diagnostics,
    planned: options.prepared.plan.writes.length,
    written: result.written,
    skipped: result.skipped,
    mediaRefs
  };
}
async function preflightWithoutWorldData(options, extraDiagnostics = []) {
  const prepared = await prepareWorldDataImportForSession({
    ...options,
    worldsDirs: [],
    preflight: { ...options.preflight, executeProjectionHandlers: false }
  });
  const diagnostics = [...extraDiagnostics, ...prepared.diagnostics];
  return prepared.imported ? preflightPlanResult(prepared.plan, diagnostics) : { imported: false, diagnostics, planned: 0, targets: [] };
}
async function preflightWorldDataForSession(options) {
  if (options.worldId) activeDimensionProvider(options.preflight);
  if (!options.worldId || !options.worldsDirs?.length) {
    return preflightWithoutWorldData(options);
  }
  const worldRoot = await resolveWorldRoot(options.worldId, options.worldsDirs);
  if (!worldRoot) {
    return preflightWithoutWorldData(options);
  }
  const manifest = await readWorldManifest(worldRoot);
  const collisions = await collisionsFor(
    worldRoot,
    manifest,
    options.preflight
  );
  if (!await worldHasData(
    worldRoot,
    manifest.worldData,
    conventionsFor(options.preflight)
  )) {
    return preflightWithoutWorldData(options, collisions);
  }
  const descriptor = await loadWorldDataDescriptor({
    worldRoot,
    worldId: options.worldId,
    worldDataPath: manifest.worldData,
    covelHome: options.covelHome,
    conventions: conventionsFor(options.preflight)
  });
  if (descriptor.diagnostics.some((diagnostic) => diagnostic.level === "error")) {
    return {
      imported: true,
      diagnostics: [...collisions, ...descriptor.diagnostics],
      planned: 0,
      targets: []
    };
  }
  const record = recordContent(options.world);
  const basePlan = await buildImportPlan({
    sessionId: options.sessionId,
    worldId: options.worldId,
    sources: descriptor.sources,
    characterSchema: record.characterSchema,
    dimensions: record.dimensions,
    deps: {
      ...options.preflight,
      // A preflight endpoint is observational: importing arbitrary plugin
      // modules here would execute side effects while claiming to be read-only.
      executeProjectionHandlers: false
    },
    now: options.now,
    locale: options.locale
  });
  const plan = basePlan.diagnostics.some((item) => item.level === "error") ? basePlan : appendDimensionPlan(
    basePlan,
    record.dimensions,
    options.preflight,
    options.locale
  );
  return preflightPlanResult(plan, [
    ...collisions,
    ...descriptor.diagnostics,
    ...plan.diagnostics,
    ...plan.mergeEvents
  ]);
}
function preflightPlanResult(plan, diagnostics) {
  return {
    imported: true,
    diagnostics,
    planned: plan.writes.length,
    targets: plan.writes.map((write) => ({
      kind: write.kind,
      target: write.target,
      sourceId: write.source.id,
      ...(write.kind === "plugin-data" || write.kind === "media-index") && {
        pluginId: write.pluginId,
        namespace: write.namespace,
        key: write.key
      },
      ...write.kind === "lorebook" && {
        pluginId: write.pluginId,
        key: write.id
      },
      ...write.kind === "character" && { key: write.key }
    }))
  };
}
class WorldDataSyncConflictError extends Error {
  code = "world_data_sync_conflict";
}
function emptyImportPlan() {
  return {
    writes: [],
    diagnostics: [],
    mergeEvents: [],
    deferredProjectionOutputs: []
  };
}
async function dimensionOnlyPlan(options, record, diagnostics) {
  const session = await options.store.getSession(options.sessionId);
  const plan = appendDimensionPlan(
    emptyImportPlan(),
    record.dimensions,
    {
      ...options.preflight,
      activePlugins: options.preflight?.activePlugins ?? session?.activePlugins
    },
    options.locale ?? session?.locale
  );
  return {
    imported: true,
    dimensionOnly: true,
    diagnostics: [...diagnostics, ...plan.diagnostics, ...plan.mergeEvents],
    plan
  };
}
async function prepareWorldDataSyncForSession(options) {
  if (!options.worldId || !options.worldsDirs?.length) {
    return preparePortableWorldDataSync(options);
  }
  const worldRoot = await resolveWorldRoot(options.worldId, options.worldsDirs);
  if (!worldRoot) {
    return preparePortableWorldDataSync(options);
  }
  const manifest = await readWorldManifest(worldRoot);
  const collisions = await collisionsFor(
    worldRoot,
    manifest,
    options.preflight
  );
  const record = recordContent(await options.store.getWorld(options.worldId));
  if (!await worldHasData(
    worldRoot,
    manifest.worldData,
    conventionsFor(options.preflight)
  )) {
    return dimensionOnlyPlan(options, record, collisions);
  }
  const descriptor = await loadWorldDataDescriptor({
    worldRoot,
    worldId: options.worldId,
    worldDataPath: manifest.worldData,
    covelHome: options.covelHome,
    conventions: conventionsFor(options.preflight)
  });
  if (descriptor.diagnostics.some((diagnostic) => diagnostic.level === "error")) {
    return {
      imported: true,
      diagnostics: [...collisions, ...descriptor.diagnostics],
      plan: emptyImportPlan()
    };
  }
  if (options.dimensionOnly) {
    return dimensionOnlyPlan(options, record, [
      ...collisions,
      ...descriptor.diagnostics
    ]);
  }
  const session = (!options.preflight?.activePlugins || options.locale === void 0) && options.store.getSession ? await options.store.getSession(options.sessionId) : null;
  const basePlan = await buildImportPlan({
    sessionId: options.sessionId,
    worldId: options.worldId,
    sources: descriptor.sources,
    characterSchema: record.characterSchema,
    dimensions: record.dimensions,
    deps: {
      ...options.preflight,
      activePlugins: options.preflight?.activePlugins ?? session?.activePlugins
    },
    now: options.now,
    locale: options.locale ?? session?.locale
  });
  const plan = appendDimensionPlan(
    basePlan,
    record.dimensions,
    {
      ...options.preflight,
      activePlugins: options.preflight?.activePlugins ?? session?.activePlugins
    },
    options.locale ?? session?.locale
  );
  return {
    imported: true,
    diagnostics: [
      ...collisions,
      ...descriptor.diagnostics,
      ...plan.diagnostics,
      ...plan.mergeEvents
    ],
    plan
  };
}
async function preparePortableWorldDataSync(options) {
  const session = !options.preflight?.activePlugins || options.locale === void 0 ? await options.store.getSession(options.sessionId) : null;
  const prepared = await prepareWorldDataImportForSession({
    sessionId: options.sessionId,
    worldId: options.worldId,
    now: options.now,
    locale: options.locale ?? session?.locale,
    world: options.worldId ? await options.store.getWorld(options.worldId) : void 0,
    preflight: {
      ...options.preflight,
      activePlugins: options.preflight?.activePlugins ?? session?.activePlugins
    }
  });
  return prepared.imported ? { imported: true, diagnostics: prepared.diagnostics, plan: prepared.plan } : {
    imported: false,
    diagnostics: prepared.diagnostics,
    plan: emptyImportPlan()
  };
}
async function syncWorldDataForSession(options) {
  const dryRun = options.dryRun === true;
  const prepared = options.prepared ?? await prepareWorldDataSyncForSession(options);
  const { diagnostics } = prepared;
  const receivers = options.receivers;
  const forReceivers = (pluginId) => !receivers || pluginId !== void 0 && receivers.includes(pluginId);
  const plan = receivers ? {
    ...prepared.plan,
    writes: prepared.plan.writes.filter(
      (write) => forReceivers("pluginId" in write ? write.pluginId : void 0)
    )
  } : prepared.plan;
  if (!prepared.imported || !options.worldId || diagnostics.some((diagnostic) => diagnostic.level === "error")) {
    return {
      imported: prepared.imported,
      dryRun,
      diagnostics,
      planned: plan.writes.length,
      upserted: 0,
      deleted: 0,
      unchanged: 0,
      conflicts: [],
      mediaRefs: []
    };
  }
  const worldId = options.worldId;
  const dimensionOnly = options.dimensionOnly || prepared.dimensionOnly;
  const selectedWrites = dimensionOnly ? plan.writes.filter(
    (write) => write.kind === "plugin-data" && write.namespace === DIMENSION_DATA_NAMESPACE
  ) : plan.writes;
  const ledgers = (await options.store.listWorldDataImportLedger(options.sessionId)).filter(
    (ledger) => ledger.managed && ledger.sourceWorldId === worldId && forReceivers(ledger.pluginId) && (!dimensionOnly || ledger.namespace === DIMENSION_DATA_NAMESPACE) && // Without a provider the world's dimensions are left out, not removed:
    // the session keeps the records it has.
    !(plan.skippedDimensions && ledger.namespace === DIMENSION_DATA_NAMESPACE)
  );
  const ledgerByKey = new Map(
    ledgers.map((ledger) => [ledgerKey(ledger), ledger])
  );
  const writesByKey = new Map(
    selectedWrites.map((write) => [writeKey(write), write])
  );
  const dimensionProviders = /* @__PURE__ */ new Set();
  const boundProvider = (await options.store.getSession(options.sessionId))?.metadata?._dimensionProviderPluginId;
  if (typeof boundProvider === "string") dimensionProviders.add(boundProvider);
  for (const ledger of ledgers)
    if (ledger.namespace === DIMENSION_DATA_NAMESPACE && ledger.pluginId)
      dimensionProviders.add(ledger.pluginId);
  for (const write of plan.writes)
    if (write.kind === "plugin-data" && write.namespace === DIMENSION_DATA_NAMESPACE)
      dimensionProviders.add(write.pluginId);
  let pendingDimensions = false;
  for (const provider of dimensionProviders) {
    const receipts = await options.store.listPluginData(
      options.sessionId,
      provider,
      DIMENSION_SETTLEMENT_NAMESPACE
    );
    pendingDimensions ||= receipts.some(
      (row) => dimensionSettlementReceiptSchema.parse(row.value).status === "pending-settlement"
    );
  }
  const deferredProjectionKeys = new Set(
    plan.deferredProjectionOutputs.map(
      (output) => `${output.sourceId}\0${output.pluginId}/${output.projectionId}\0${output.outputId}`
    )
  );
  const deferredSources = new Map(
    plan.deferredSources?.map((source) => [source.sourceId, source.scope])
  );
  const conflicts = [];
  let unchanged = 0;
  let upserted = 0;
  let deleted = 0;
  const writesToApply = [];
  const ledgersToDelete = [];
  for (const ledger of ledgers) {
    if (writesByKey.has(ledgerKey(ledger))) continue;
    const deferredKey = deferredProjectionLedgerKey(ledger);
    const deferredSourceScope = deferredSources.get(ledger.sourceId);
    if (deferredSourceScope === "all" || deferredSourceScope === "primary" && !deferredKey || deferredKey && deferredProjectionKeys.has(deferredKey)) {
      unchanged++;
      continue;
    }
    const currentHash = await currentHashForLedger({
      store: options.store,
      sessionId: options.sessionId,
      ledger
    });
    if (currentHash === null) {
      ledgersToDelete.push(ledger);
      deleted++;
      continue;
    }
    if (ledger.namespace === DIMENSION_DATA_NAMESPACE && pendingDimensions || currentHash !== ledger.valueHash && (!options.force || ledger.namespace === DIMENSION_DATA_NAMESPACE)) {
      conflicts.push(syncConflictForLedger(ledger, "modified"));
      continue;
    }
    ledgersToDelete.push(ledger);
    deleted++;
  }
  for (const write of plan.writes) {
    const key = writeKey(write);
    const ledger = ledgerByKey.get(key);
    if (!ledger) {
      if (write.kind === "plugin-data" && write.namespace === DIMENSION_DATA_NAMESPACE) {
        const row = await options.store.getPluginData(
          options.sessionId,
          write.pluginId,
          DIMENSION_DATA_NAMESPACE,
          write.key
        );
        const record = row ? dimensionRecordSchema.parse(row.value) : void 0;
        const evolved = record !== void 0 && (record.lastTrackedSource !== void 0 || !dimensionsJsonEqual(record.value, record.definition.initialValue));
        const incoming = dimensionRecordSchema.safeParse(write.value);
        const redefinedWhilePending = record !== void 0 && pendingDimensions && !(incoming.success && dimensionsJsonEqual(record.definition, incoming.data.definition));
        if (evolved || redefinedWhilePending) {
          conflicts.push({
            target: `plugin-data:${write.pluginId}:${write.namespace}`,
            key: write.key,
            sourceId: write.source.id,
            reason: "modified"
          });
          continue;
        }
      }
      writesToApply.push(write);
      upserted++;
      continue;
    }
    if (ledger.namespace === DIMENSION_DATA_NAMESPACE && write.sourceDigest === ledger.sourceDigest) {
      unchanged++;
      continue;
    }
    const currentHash = await currentHashForLedger({
      store: options.store,
      sessionId: options.sessionId,
      ledger
    });
    if (currentHash === null) {
      if (!options.force) {
        conflicts.push(syncConflictForLedger(ledger, "missing"));
        continue;
      }
      ledgersToDelete.push(ledger);
      writesToApply.push(write);
      upserted++;
      continue;
    }
    if (ledger.namespace === DIMENSION_DATA_NAMESPACE && pendingDimensions || currentHash !== ledger.valueHash && (!options.force || ledger.namespace === DIMENSION_DATA_NAMESPACE)) {
      conflicts.push(syncConflictForLedger(ledger, "modified"));
      continue;
    }
    if (write.sourceDigest === ledger.sourceDigest) {
      unchanged++;
      continue;
    }
    ledgersToDelete.push(ledger);
    writesToApply.push(write);
    upserted++;
  }
  if (dryRun) {
    return {
      imported: true,
      dryRun,
      diagnostics,
      planned: plan.writes.length,
      upserted,
      deleted,
      unchanged,
      conflicts,
      mediaRefs: []
    };
  }
  const mediaRefs = [];
  const pendingMediaUnrefs = [];
  const materialized = await materializeMediaIndexWrites({
    mediaStore: options.mediaStore,
    sessionId: options.sessionId,
    writes: writesToApply
  });
  mediaRefs.push(...materialized.mediaRefs);
  const materializedWritesToApply = materialized.writes;
  let committed = false;
  try {
    await options.store.withTransaction(async (tx) => {
      for (const provider of dimensionProviders) {
        await tx.compareAndSetPluginDataBatch(options.sessionId, provider, []);
        const settlementRegistered = !pendingDimensions && (await tx.listPluginData(
          options.sessionId,
          provider,
          DIMENSION_SETTLEMENT_NAMESPACE
        )).some(
          (row) => dimensionSettlementReceiptSchema.parse(row.value).status === "pending-settlement"
        );
        if (settlementRegistered)
          throw new WorldDataSyncConflictError(
            "world-data sync aborted: a dimension settlement became pending after the conflict check"
          );
      }
      {
        for (const ledger of ledgersToDelete) {
          if (options.force && ledger.namespace !== DIMENSION_DATA_NAMESPACE)
            continue;
          const freshHash = await currentHashForLedger({
            store: tx,
            sessionId: options.sessionId,
            ledger
          });
          if (freshHash !== null && freshHash !== ledger.valueHash) {
            throw new WorldDataSyncConflictError(
              `world-data sync aborted: "${ledgerKey(ledger)}" changed after the conflict check`
            );
          }
        }
      }
      const rewritesCharacters = materializedWritesToApply.some(
        (write) => write.kind === "character"
      );
      const createdAtById = new Map(
        rewritesCharacters ? (await tx.listCharacters(options.sessionId)).map(
          (record) => [record.id, record.createdAt]
        ) : []
      );
      const writesToCommit = materializedWritesToApply.map((write) => {
        if (write.kind !== "character") return write;
        const createdAt = createdAtById.get(write.record.id);
        return createdAt === void 0 ? write : { ...write, record: { ...write.record, createdAt } };
      });
      for (const ledger of ledgersToDelete) {
        if (!(ledger.namespace === DIMENSION_DATA_NAMESPACE && writesByKey.has(ledgerKey(ledger))))
          await deleteLedgerTarget({
            store: tx,
            sessionId: options.sessionId,
            ledger,
            onMediaUnref: (mediaId) => pendingMediaUnrefs.push(mediaId)
          });
        await tx.deleteWorldDataImportLedger(options.sessionId, ledger.id);
      }
      if (writesToCommit.length > 0) {
        const writeResult = await writeImportPlan({
          store: tx,
          // Media-index writes were materialized above, before opening the DB
          // transaction. Keeping this undefined guards against future write
          // shapes accidentally performing filesystem I/O in the transaction.
          mediaStore: void 0,
          sessionId: options.sessionId,
          worldId,
          now: options.now,
          plan: {
            writes: writesToCommit,
            diagnostics: [],
            mergeEvents: [],
            deferredProjectionOutputs: []
          },
          deferMediaFinalize: options.deferMediaFinalize
        });
        mediaRefs.push(...writeResult.mediaRefs);
      }
    });
    committed = true;
    if (options.mediaStore && pendingMediaUnrefs.length > 0) {
      await releaseUnusedSessionMediaRefs({
        store: options.store,
        mediaStore: options.mediaStore,
        sessionId: options.sessionId,
        mediaIds: pendingMediaUnrefs
      });
    }
    if (mediaRefs.length > 0) {
      await finalizeWorldDataMediaRefs({
        mediaStore: options.mediaStore,
        refs: mediaRefs
      });
    }
    return {
      imported: true,
      dryRun,
      diagnostics,
      planned: plan.writes.length,
      upserted,
      deleted,
      unchanged,
      conflicts,
      mediaRefs
    };
  } finally {
    if (!committed)
      await releaseWorldDataMediaRefs({
        mediaStore: options.mediaStore,
        refs: mediaRefs
      });
  }
}
export {
  WorldDataSyncConflictError,
  applyPreparedWorldDataImportForSession,
  finalizeWorldDataMediaRefs,
  preflightWorldDataForSession,
  prepareWorldDataImportForSession,
  prepareWorldDataSyncForSession,
  releaseWorldDataMediaRefs,
  syncWorldDataForSession
};
