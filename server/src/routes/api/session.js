import { readLockedSession } from "./session/locked-mutation.js";
import {
  invalidateSessionEvents,
  sessionEventBus
} from "./session/session-events.js";
import { withSettledSessionLock } from "./plugin-rpc/settled-request.js";
import { characterSchemaSchema, sessionContentLocale } from "@covel/shared";
import { withWritableWorld } from "./worlds/mutation-guard.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import {
  isBlockingWorldRequirement,
  isDependencyRejection,
  isSetupRuntime,
  pluginHasTextIn
} from "@covel/shared";
import {
  pluginRuntimeManifests
} from "@covel/plugin-loader";
import { SessionAlreadyExistsError } from "@covel/store/errors";
import {
  restartSessionRandom,
  runSessionStartHook,
  runWithHookScope
} from "@covel/runtime";
import { errorBody, readJsonBody } from "../../api-error.js";
import { readPluginUserSettings } from "./plugin-user-settings.js";
import { loadSessionHookScope } from "./session/hook-scope.js";
import { normalizeLocale } from "../../lib/validators.js";
import {
  isProductSessionVisible,
  isProductWorldVisible,
  newProductPlayer,
  persistProductPlayer,
  PRODUCT_PLAYER_KEY,
  productWorldId
} from "../../product-world.js";
import {
  finalizeWorldDataMediaRefs,
  releaseWorldDataMediaRefs,
  applyPreparedWorldDataImportForSession,
  prepareWorldDataImportForSession
} from "../../world-data/session-import.js";
import { worldDataImportNotices } from "../../world-data/receiver-import.js";
import {
  decorateSessionList,
  withEmbeddingMetadata
} from "./session/embedding.js";
import { allowsAccess, requireAccess } from "../../host-profile.js";
import {
  mintSessionOwnerToken,
  mintSessionApprovalScope,
  resolveSessionParam,
  sessionIncarnationIdentity,
  publicSessionMetadata,
  publicSessionIncarnation,
  SESSION_APPROVAL_SCOPE_KEY,
  SESSION_INCARNATION_KEY,
  SESSION_LIFECYCLE_PENDING_KEY,
  SESSION_OWNER_TOKEN_HASH_KEY
} from "./session/session-guard.js";
import {
  resolveSessionPluginPlan,
  confirmedPluginIds,
  storedPluginSelection,
  unknownPluginIds,
  unmetRequirementMessage,
  worldRequiredContracts
} from "./session/plugins.js";
import {
  buildSessionPatchUpdates,
  parseCreateSessionBody
} from "./session/request-helpers.js";
import { importWorldEmbeddedLorebook } from "./session/world-lorebook.js";
import { registerSessionMediaTokenRoute } from "./session/media-token-route.js";
import { registerSessionPluginRoutes } from "./session/plugin-routes.js";
import { registerSessionViewRoute } from "./session/view-route.js";
import { registerSessionDeleteRoute } from "./session/delete-route.js";
import { registerSessionMemoryIndexRoutes } from "./session/memory-index-route.js";
import {
  fireSessionEnd,
  lifecycleLeaseIsFresh,
  readSessionLifecyclePending,
  withoutLifecyclePending
} from "./session/lifecycle.js";
async function clearLifecycleMarker(c, id, expectedIncarnation, lifecycle) {
  const store = c.get("store");
  return c.get("sessionLock").withLock(id, async () => {
    const live = await store.getSession(id);
    if (!live) {
      return c.json(
        errorBody(`Session disappeared during ${lifecycle.event}`, {
          code: "session_incarnation_changed"
        }),
        409
      );
    }
    if (sessionIncarnationIdentity(live) !== expectedIncarnation || readSessionLifecyclePending(live)?.opId !== lifecycle.opId) {
      return c.json(
        errorBody(`Session lifecycle changed during ${lifecycle.event}`, {
          code: "session_lifecycle_changed"
        }),
        409
      );
    }
    const metadata = withoutLifecyclePending(live.metadata);
    const updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    try {
      await store.updateSession(id, { metadata, updatedAt });
    } catch (error) {
      const persisted = await store.getSession(id);
      const pending = persisted ? readSessionLifecyclePending(persisted) : void 0;
      if (!persisted || sessionIncarnationIdentity(persisted) !== expectedIncarnation || pending && pending.opId !== lifecycle.opId) {
        return c.json(
          errorBody(
            `Session lifecycle changed during ${lifecycle.event} cleanup`,
            {
              code: "session_lifecycle_changed"
            }
          ),
          409
        );
      }
      console.warn(
        `[sessions] failed to clear ${lifecycle.event} lifecycle marker:`,
        error instanceof Error ? error.message : String(error)
      );
      return persisted;
    }
    return { ...live, metadata, updatedAt };
  });
}
const sessionRoutes = new Hono();
registerSessionMediaTokenRoute(sessionRoutes);
registerSessionPluginRoutes(sessionRoutes);
registerSessionViewRoute(sessionRoutes);
registerSessionDeleteRoute(sessionRoutes);
registerSessionMemoryIndexRoutes(sessionRoutes);
function sessionHasSetupRuntime(pluginIds, registry) {
  for (const pluginId of pluginIds) {
    const entry = registry.get(pluginId);
    if (!entry) continue;
    const manifests = pluginRuntimeManifests(entry).map(
      ({ manifest }) => manifest
    );
    for (const manifest of manifests) {
      if (isSetupRuntime(manifest)) return true;
    }
  }
  return false;
}
function sanitizeSessionForResponse(session) {
  return {
    ...session,
    incarnation: publicSessionIncarnation(session),
    metadata: publicSessionMetadata(session.metadata)
  };
}
sessionRoutes.get("/", async (c) => {
  if (!allowsAccess(c, "session.list")) {
    return c.json({ items: [] });
  }
  const store = c.get("store");
  const worldId = c.req.query("worldId");
  const sessions = await store.listSessions();
  const filtered = sessions.filter(
    (session) => isProductSessionVisible(c, session) && (!worldId || session.worldId === worldId)
  );
  const decorated = await decorateSessionList(store, filtered);
  return c.json({ items: decorated.map(sanitizeSessionForResponse) });
});
sessionRoutes.post("/", async (c) => {
  const createDenied = requireAccess(c, "session.create");
  if (createDenied) return createDenied;
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  const worldsDirs = c.get("worldsDirs");
  const covelHome = c.get("covelHome");
  const decodedUserSettings = readPluginUserSettings(c);
  if (!decodedUserSettings.ok) return decodedUserSettings.response;
  const parsed = await readJsonBody(c);
  if (parsed instanceof Response) return parsed;
  const body = parsed.body;
  const parsedCreate = parseCreateSessionBody(body);
  if (!parsedCreate.ok) {
    return c.json(errorBody(parsedCreate.error), 400);
  }
  const rawWorldId = parsedCreate.worldId;
  if (!isProductWorldVisible(rawWorldId)) {
    return c.json(errorBody("World not available"), 404);
  }
  const rawId = parsedCreate.id;
  const prefix = rawWorldId ?? "session";
  const suffix = randomUUID().slice(0, 8);
  const id = rawId ?? `${prefix}-${suffix}`;
  const unknownPlugins = unknownPluginIds(
    parsedCreate.requestedPlugins,
    pluginRegistry
  );
  if (unknownPlugins.length > 0) {
    return c.json(
      errorBody(`Unknown plugin IDs: ${unknownPlugins.join(", ")}`),
      400
    );
  }
  const requestedLocale = normalizeLocale(body.locale);
  const world = rawWorldId ? await store.getWorld(rawWorldId) : void 0;
  if (productWorldId() && !world) {
    return c.json(errorBody("World not found"), 404);
  }
  const contentLocale = sessionContentLocale(
    world ?? void 0,
    requestedLocale
  );
  const requiredContracts = rawWorldId ? worldRequiredContracts(world) : [];
  const selection = resolveSessionPluginPlan(
    parsedCreate.requestedPlugins,
    pluginRegistry,
    { excluded: parsedCreate.excludedPlugins, requiredContracts }
  );
  const failure = selection.rejected.find(
    (item) => !["approval-required", "excluded", "default-replaced"].includes(
      item.code
    ) && !isDependencyRejection(item) && (parsedCreate.requestedPlugins.includes(item.pluginId) || pluginRegistry.get(item.pluginId)?.packageManifest?.plugin?.kind === "core")
  );
  if (failure)
    return c.json(
      errorBody(`Plugin ${failure.pluginId}: ${failure.reason}`, {
        code: "plugin_rejected",
        details: failure
      }),
      400
    );
  for (const unmet of selection.unmet.filter(isBlockingWorldRequirement))
    console.warn(
      `[sessions] world ${rawWorldId}: ${unmetRequirementMessage(unmet)}`
    );
  const plugins = confirmedPluginIds(
    selection,
    parsedCreate.requestedPlugins,
    pluginRegistry
  );
  if (rawWorldId) {
    const worldAccess = await withWritableWorld(
      c,
      rawWorldId,
      async () => void 0
    );
    if (worldAccess instanceof Response) return worldAccess;
  }
  const owner = mintSessionOwnerToken();
  const productPlayer = newProductPlayer(c);
  const phase = sessionHasSetupRuntime(
    selection.active,
    pluginRegistry
  ) ? "setup" : "playing";
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const startLifecycle = {
    opId: randomUUID(),
    event: "SessionStart",
    startedAt: now
  };
  const session = {
    id,
    worldId: rawWorldId,
    // The untrusted request locale was validated above: it flows into
    // locale-variant file-path construction (world-data importer) and
    // localized prompt text, so it is never stored verbatim.
    locale: contentLocale.locale,
    status: "active",
    phase,
    completedPlayerTurns: 0,
    setupRuntimes: {},
    // Persist selection; execution and lifecycle hooks use only live grants.
    activePlugins: plugins,
    createdAt: now,
    updatedAt: now,
    metadata: {
      ...productPlayer ? { [PRODUCT_PLAYER_KEY]: productPlayer } : {},
      pluginSelection: storedPluginSelection({
        requested: parsedCreate.requestedPlugins,
        excluded: parsedCreate.excludedPlugins,
        requiredContracts
      }),
      ...parsedCreate.loreOverride !== void 0 ? { loreOverride: parsedCreate.loreOverride } : {},
      [SESSION_OWNER_TOKEN_HASH_KEY]: owner.tokenHash,
      [SESSION_APPROVAL_SCOPE_KEY]: mintSessionApprovalScope(),
      [SESSION_INCARNATION_KEY]: randomUUID(),
      [SESSION_LIFECYCLE_PENDING_KEY]: startLifecycle
    }
  };
  const startScope = await loadSessionHookScope({
    store,
    pluginRegistry,
    session: { ...session, activePlugins: plugins },
    userSettings: decodedUserSettings.settings
  });
  const preparedWorldData = await prepareWorldDataImportForSession({
    world,
    sessionId: id,
    worldId: rawWorldId,
    worldsDirs,
    covelHome,
    mediaStore: c.get("mediaStore"),
    now,
    locale: session.locale,
    // Only plugins that run take part: a projection is plugin code.
    preflight: {
      activePlugins: selection.active,
      registry: pluginRegistry
    }
  });
  for (const diagnostic of preparedWorldData.diagnostics)
    if (diagnostic.code === "convention-collision" || diagnostic.code === "dimension-provider-missing")
      console.warn(`[sessions] world ${rawWorldId}: ${diagnostic.message}`);
  const ignoredDimensions = preparedWorldData.imported ? preparedWorldData.plan.skippedDimensions ?? [] : [];
  const sessionLock = c.get("sessionLock");
  let creationCommitted = false;
  const commitCreation = async () => {
    let importedMediaRefs;
    try {
      importedMediaRefs = await store.withTransaction(async (tx) => {
        await tx.createSession(session);
        const worldForSchema = rawWorldId ? await tx.getWorld(rawWorldId) : null;
        const schema = worldForSchema?.metadata?.characterSchema;
        if (schema) {
          const parsedSchema = characterSchemaSchema.parse({
            ...schema,
            version: 1
          });
          await tx.upsertCharacterSchema({
            ...parsedSchema,
            sessionId: id,
            createdAt: now,
            updatedAt: now
          });
        }
        const importedWorldData = await applyPreparedWorldDataImportForSession({
          store: tx,
          mediaStore: c.get("mediaStore"),
          sessionId: id,
          worldId: rawWorldId,
          now,
          prepared: preparedWorldData,
          deferMediaFinalize: true
        });
        if (!importedWorldData.imported || preparedWorldData.imported && preparedWorldData.portableOnly) {
          await importWorldEmbeddedLorebook(tx, id, rawWorldId, now);
        }
        return importedWorldData.mediaRefs;
      });
      creationCommitted = true;
      restartSessionRandom(id);
    } catch (error) {
      if (error instanceof SessionAlreadyExistsError) {
        return c.json(errorBody(error.message, { code: error.code }), 409);
      }
      throw error;
    }
    try {
      await finalizeWorldDataMediaRefs({
        mediaStore: c.get("mediaStore"),
        refs: importedMediaRefs
      });
    } catch (err) {
      creationCommitted = false;
      await store.deleteSession(id);
      if (c.get("eventBus"))
        invalidateSessionEvents(c.get("eventBus"), session);
      await c.get("mediaStore")?.releaseSession(id);
      throw err;
    }
    await pluginRegistry.applyPersistedActivations(
      id,
      plugins,
      async () => {
        if (!await store.getSession(id)) {
          throw new Error(`Session "${id}" vanished before plugin activation`);
        }
      },
      publicSessionIncarnation(session)
    );
    try {
      await store.updateSession(id, {
        metadata: {
          ...session.metadata,
          [SESSION_LIFECYCLE_PENDING_KEY]: {
            ...startLifecycle,
            startedAt: (/* @__PURE__ */ new Date()).toISOString()
          }
        },
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      return { runStartHook: true };
    } catch (error) {
      console.warn(
        "[sessions] failed to refresh SessionStart lifecycle lease; skipping hook:",
        error instanceof Error ? error.message : String(error)
      );
      return { runStartHook: false };
    }
  };
  const created = await sessionLock.withLock(
    id,
    () => rawWorldId ? withWritableWorld(c, rawWorldId, commitCreation) : commitCreation()
  ).finally(async () => {
    if (!creationCommitted)
      await releaseWorldDataMediaRefs({
        mediaStore: c.get("mediaStore"),
        refs: preparedWorldData.imported ? preparedWorldData.mediaRefs : []
      });
  });
  if (created instanceof Response) {
    return created;
  }
  const expectedIncarnation = sessionIncarnationIdentity(session);
  if (created.runStartHook) {
    try {
      await runWithHookScope(
        startScope,
        () => runSessionStartHook(
          {
            pipeline: c.get("hookPipeline"),
            sessionId: id,
            turnId: "",
            eventBus: c.get("eventBus") && sessionEventBus(c.get("eventBus"), session)
          },
          { sessionId: id, worldId: rawWorldId }
        )
      );
    } catch (err) {
      console.warn(
        "[sessions] SessionStart hook failed:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }
  const responseSession = await clearLifecycleMarker(
    c,
    id,
    expectedIncarnation,
    startLifecycle
  );
  if (responseSession instanceof Response) return responseSession;
  const untranslatedPlugins = selection.active.filter(
    (pluginId) => !pluginHasTextIn(
      pluginRegistry.get(pluginId)?.languages,
      contentLocale.locale
    )
  );
  const worldDataNotices = worldDataImportNotices(
    preparedWorldData.diagnostics
  );
  if (productPlayer) persistProductPlayer(c, productPlayer);
  return c.json(
    {
      ...sanitizeSessionForResponse(responseSession),
      ownerToken: owner.token,
      // Present when the world has no edition in the requested language and
      // the session is in the world's own language instead.
      ...contentLocale.changed ? { requestedLocale } : {},
      // Active plugins with no labels in the session's language: their
      // panels show English. Never a reason to refuse the session.
      ...untranslatedPlugins.length > 0 ? { pluginsWithoutLocale: untranslatedPlugins } : {},
      // Contracts the world requires that no active plugin provides, and
      // dimensions no active plugin stores. The session runs without them.
      ...selection.unmet.length > 0 ? { unmetRequirements: selection.unmet } : {},
      ...ignoredDimensions.length > 0 ? { ignoredDimensions } : {},
      ...worldDataNotices.length > 0 ? { worldDataNotices } : {}
    },
    201
  );
});
sessionRoutes.get("/:id", async (c) => {
  const store = c.get("store");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const session = guard.session;
  return c.json(
    sanitizeSessionForResponse(await withEmbeddingMetadata(store, session))
  );
});
sessionRoutes.patch("/:id", async (c) => {
  const store = c.get("store");
  const id = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const expectedIncarnation = sessionIncarnationIdentity(guard.session);
  const decodedUserSettings = readPluginUserSettings(c);
  if (!decodedUserSettings.ok) return decodedUserSettings.response;
  const parsed = await readJsonBody(c);
  if (parsed instanceof Response) return parsed;
  const body = parsed.body;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const parsedPatch = buildSessionPatchUpdates(body, now);
  if (!parsedPatch.ok) {
    return c.json(errorBody(parsedPatch.error), 400);
  }
  const updates = parsedPatch.updates;
  const updated = await withSettledSessionLock(c, id, async () => {
    const session = await readLockedSession({
      c,
      store,
      sessionId: id,
      expectedSession: guard.session,
      allowedStatuses: "any"
    });
    if (session instanceof Response) return session;
    if (session.status === "ended" && updates.status !== void 0 && updates.status !== "ended") {
      return c.json(
        errorBody("Ended sessions cannot be reactivated", {
          code: "session_ended"
        }),
        409
      );
    }
    const fireEnd = updates.status === "ended" && session.status !== "ended";
    const existingLifecycle = readSessionLifecyclePending(session);
    if (updates.status !== void 0 && updates.status !== session.status && existingLifecycle && lifecycleLeaseIsFresh(existingLifecycle)) {
      return c.json(
        errorBody(
          `Session lifecycle hook ${existingLifecycle.event} is still running`,
          { code: "session_lifecycle_busy" }
        ),
        409
      );
    }
    const endLifecycle = fireEnd ? {
      opId: randomUUID(),
      event: "SessionEnd",
      startedAt: (/* @__PURE__ */ new Date()).toISOString()
    } : void 0;
    const persistedUpdates = endLifecycle ? {
      ...updates,
      metadata: {
        ...withoutLifecyclePending(session.metadata),
        [SESSION_LIFECYCLE_PENDING_KEY]: endLifecycle
      }
    } : updates;
    const hookScope = fireEnd ? await loadSessionHookScope({
      store,
      pluginRegistry: c.get("pluginRegistry"),
      session,
      userSettings: decodedUserSettings.settings
    }) : void 0;
    await store.updateSession(id, persistedUpdates);
    return {
      session,
      merged: { ...session, ...persistedUpdates },
      fireEnd,
      endLifecycle,
      hookScope
    };
  });
  if (updated instanceof Response) return updated;
  if (updated.hookScope) {
    c.get("clearSessionToolOverrides")?.(id);
    c.get("clearCompactionFailures")?.(id);
    await fireSessionEnd(
      c.get("hookPipeline"),
      c.get("eventBus") && sessionEventBus(c.get("eventBus"), updated.merged),
      id,
      updated.hookScope,
      "ended"
    );
  }
  let responseSession = updated.merged;
  if (updated.endLifecycle) {
    responseSession = await clearLifecycleMarker(
      c,
      id,
      expectedIncarnation,
      updated.endLifecycle
    );
  }
  if (responseSession instanceof Response) return responseSession;
  return c.json(sanitizeSessionForResponse(responseSession));
});
export {
  sessionRoutes
};
