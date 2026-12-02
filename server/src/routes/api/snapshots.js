import {
  publicIncarnationTag,
  publicSessionIncarnation
} from "./session/session-guard.js";
import { scheduleMemoryIngest } from "./commit-execution.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import { withWritableWorld } from "./worlds/mutation-guard.js";
import { requireAccess } from "../../host-profile.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import {
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  collectMediaRefIds,
  isControlPlanePluginDataNamespace
} from "@covel/shared";
import { rebindSnapshotPayloadSession } from "@covel/store/session";
import { buildSnapshotPayload } from "@covel/runtime";
import { registeredConcealedRuntimeIds } from "./concealed-runtimes.js";
import { suspensionSummary } from "./resume.js";
import {
  isPublicPluginDataRecord,
  publicPluginDataValue
} from "./plugin-rpc/runtime-job-public.js";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import { errorBody, logRequestError, parseJsonBody } from "../../api-error.js";
import { SAFE_SESSION_ID_RE } from "../../lib/validators.js";
import { nextCursorFrom, parseCursorQuery } from "./cursor-params.js";
import {
  ForkCursorMissingError,
  copyForkDisplayMessages
} from "./fork-display-messages.js";
import {
  ForkStateSchemaMissingError,
  copyForkStateSchemas
} from "./fork-state-schemas.js";
import { copyForkRuntimeExports } from "./fork-runtime-exports.js";
import {
  mintSessionOwnerToken,
  mintSessionApprovalScope,
  resolveSessionParam,
  SESSION_APPROVAL_SCOPE_KEY,
  SESSION_INCARNATION_KEY,
  SESSION_OWNER_TOKEN_HASH_KEY
} from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
class MediaReferenceForbiddenError extends Error {
}
class ForkMediaReferenceWriteError extends Error {
  constructor(mediaId, cause) {
    super(
      `failed to reference media ${mediaId}: ${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.mediaId = mediaId;
    this.name = "ForkMediaReferenceWriteError";
  }
  mediaId;
}
const snapshotRoutes = new Hono();
snapshotRoutes.post("/:id/snapshots", async (c) => {
  const sessionId = c.req.param("id");
  const store = c.get("store");
  const sessionLock = c.get("sessionLock");
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  return withLockedSessionMutation({
    c,
    store,
    sessionLock,
    sessionId,
    expectedSession: resolved.session,
    allowedStatuses: "any",
    mutate: async (session) => {
      const [latest] = await store.queryTurnResults(sessionId, {
        newestFirst: true,
        limit: 1
      });
      const latestTurnId = latest?.turnId ?? `turn-${session.completedPlayerTurns}`;
      const payload = await buildSnapshotPayload(
        store,
        sessionId,
        latestTurnId
      );
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const snapshot = {
        id: randomUUID(),
        sessionId,
        turnId: latestTurnId,
        kind: "manual",
        payload,
        createdAt: now
      };
      await store.saveSnapshot(snapshot);
      const eventBus = c.get("eventBus");
      if (eventBus) {
        eventBus.emit({
          sessionIncarnation: publicSessionIncarnation(session),
          id: randomUUID(),
          type: "event",
          topic: "session",
          sessionId,
          timestamp: now,
          payload: {
            _subTopic: "session",
            _subType: "state.snapshot.created",
            turnId: latestTurnId,
            snapshotId: snapshot.id,
            kind: "manual"
          }
        });
      }
      return c.json(
        playerSnapshot(
          snapshot,
          registeredConcealedRuntimeIds(c.get("pluginRegistry"))
        ),
        201
      );
    }
  });
});
const SNAPSHOT_LIST_DEFAULT_LIMIT = 50;
snapshotRoutes.get("/:id/snapshots", async (c) => {
  const sessionId = c.req.param("id");
  const store = c.get("store");
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const cursor = parseCursorQuery(c, SNAPSHOT_LIST_DEFAULT_LIMIT);
  if (!cursor.ok) {
    return c.json(
      errorBody("Invalid pagination cursor", { code: "invalid_cursor" }),
      400
    );
  }
  const { limit, before } = cursor;
  const page = await store.listSnapshotsPage(sessionId, { limit, before });
  const snapshots = page.map((s) => ({
    id: s.id,
    sessionId: s.sessionId,
    turnId: s.turnId,
    kind: s.kind,
    ...s.parentId !== void 0 ? { parentId: s.parentId } : {},
    createdAt: s.createdAt,
    payloadSize: s.size
  }));
  return c.json({ items: snapshots, nextCursor: nextCursorFrom(page, limit) });
});
function playerSnapshot(snapshot, concealed) {
  const { payload } = snapshot;
  return {
    ...snapshot,
    payload: {
      ...payload,
      pluginData: payload.pluginData.flatMap((record) => {
        if (!isPublicPluginDataRecord(record)) return [];
        const value = publicPluginDataValue(record);
        return value === void 0 ? [] : [{ ...record, value }];
      }),
      runtimeExports: payload.runtimeExports.filter(
        (record) => !concealed.has(record.producerRuntimeId)
      ),
      // Continuations hold the suspended runtime's full prompt.
      suspensions: payload.suspensions.map(suspensionSummary)
    }
  };
}
snapshotRoutes.get("/:id/snapshots/:snapshotId", async (c) => {
  const sessionId = c.req.param("id");
  const snapshotId = c.req.param("snapshotId");
  const store = c.get("store");
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const snapshot = await store.getSnapshot(snapshotId);
  if (!snapshot || snapshot.sessionId !== sessionId) {
    return c.json(errorBody("Snapshot not found", { code: "not_found" }), 404);
  }
  return c.json(
    playerSnapshot(
      snapshot,
      registeredConcealedRuntimeIds(c.get("pluginRegistry"))
    )
  );
});
snapshotRoutes.post("/:id/fork", rateLimiter({ max: 10 }), async (c) => {
  const createDenied = requireAccess(c, "session.create");
  if (createDenied) return createDenied;
  const parentSessionId = c.req.param("id");
  const store = c.get("store");
  const sessionLock = c.get("sessionLock");
  const mediaStore = c.get("mediaStore");
  const parsedBody = await parseJsonBody(
    c,
    z.object({ fromSnapshotId: z.string().min(1) }).strict()
  );
  if (parsedBody instanceof Response) return parsedBody;
  const { fromSnapshotId } = parsedBody.body;
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  return withLockedSessionMutation({
    c,
    store,
    sessionLock,
    sessionId: parentSessionId,
    expectedSession: resolved.session,
    allowedStatuses: "any",
    mutate: async (parentSession) => {
      const snapshot = await store.getSnapshot(fromSnapshotId);
      if (!snapshot || snapshot.sessionId !== parentSessionId) {
        return c.json(
          errorBody("Snapshot not found", { code: "not_found" }),
          404
        );
      }
      const nowIso = (/* @__PURE__ */ new Date()).toISOString();
      const snapshotSession = snapshot.payload.session;
      const prefix = parentSession.worldId ?? "fork";
      const childSessionId = `${prefix}-${randomUUID().slice(0, 8)}`;
      if (!SAFE_SESSION_ID_RE.test(childSessionId)) {
        return c.json(
          errorBody("Failed to mint valid child session id", {
            code: "fork_failed"
          }),
          500
        );
      }
      const pluginRegistry = c.get("pluginRegistry");
      const childActivePlugins = snapshotSession.activePlugins.filter(
        (pluginId) => {
          const entry = pluginRegistry?.get(pluginId);
          if (!pluginRegistry) return true;
          if (!entry) return true;
          return getPluginTrustInfo(pluginId, entry?.source).autoLoad;
        }
      );
      const boundProvider = snapshotSession.dimensionProviderPluginId;
      const keepsProvider = boundProvider !== void 0 && childActivePlugins.includes(boundProvider);
      if (boundProvider !== void 0 && !keepsProvider && snapshot.payload.pluginData.some(
        (row) => row.pluginId === boundProvider && (row.namespace === DIMENSION_DATA_NAMESPACE || row.namespace === DIMENSION_SETTLEMENT_NAMESPACE)
      )) {
        return c.json(
          errorBody(
            `Cannot fork: "${boundProvider}" holds this session's dimensions, and a fork cannot enable it without the player's approval`,
            { code: "dimension_provider_required" }
          ),
          409
        );
      }
      return sessionLock.withLock(childSessionId, async () => {
        const childOwner = mintSessionOwnerToken();
        const childIncarnationNonce = randomUUID();
        const now = nowIso;
        let forkSnapshot;
        const forkMediaIds = [];
        const missingMediaIds = /* @__PURE__ */ new Set();
        try {
          const materializeChild = async (tx) => {
            await tx.createSession({
              id: childSessionId,
              worldId: parentSession.worldId,
              status: snapshotSession.status === "ended" ? "paused" : snapshotSession.status,
              phase: snapshotSession.phase,
              completedPlayerTurns: snapshotSession.completedPlayerTurns,
              setupRuntimes: snapshotSession.setupRuntimes,
              locale: snapshotSession.locale,
              activePlugins: childActivePlugins,
              runtimeModelOverrides: snapshotSession.runtimeModelOverrides,
              metadata: {
                ...snapshotSession.loreOverride !== void 0 ? { loreOverride: snapshotSession.loreOverride } : {},
                // Carry the dimension provider binding into the fork so the
                // child's settlement barrier can resolve its owner instead of
                // deadlocking on a missing provider. The snapshot surfaces it
                // under SnapshotSessionState.dimensionProviderPluginId.
                ...keepsProvider ? { _dimensionProviderPluginId: boundProvider } : {},
                [SESSION_OWNER_TOKEN_HASH_KEY]: childOwner.tokenHash,
                [SESSION_APPROVAL_SCOPE_KEY]: mintSessionApprovalScope(),
                [SESSION_INCARNATION_KEY]: childIncarnationNonce
              },
              createdAt: now,
              updatedAt: now
            });
            for (const ch of snapshot.payload.characters) {
              const record = {
                ...ch,
                sessionId: childSessionId
              };
              await tx.upsertCharacter(record);
            }
            const gamePluginData = snapshot.payload.pluginData.filter(
              (pd) => !isControlPlanePluginDataNamespace(pd.namespace)
            );
            const childStateSchemas = await copyForkStateSchemas(
              tx,
              snapshot,
              childSessionId,
              now
            );
            for (const se of snapshot.payload.stateEntries) {
              const record = {
                ...se,
                id: randomUUID(),
                sessionId: childSessionId
              };
              await tx.upsertStateEntry(record);
            }
            const pluginDataBatch = gamePluginData.map(
              (pd) => ({
                ...pd,
                id: randomUUID(),
                sessionId: childSessionId
              })
            );
            if (pluginDataBatch.length > 0) {
              await tx.setPluginDataBatch(pluginDataBatch);
            }
            const childSuspensions = [];
            for (const susp of snapshot.payload.suspensions) {
              const record = {
                ...susp,
                id: randomUUID(),
                sessionId: childSessionId
              };
              await tx.saveSuspension(record);
              childSuspensions.push(record);
            }
            if (snapshot.payload.characterSchema) {
              await tx.upsertCharacterSchema({
                ...snapshot.payload.characterSchema,
                sessionId: childSessionId
              });
            }
            if (snapshot.payload.lorebookEntries.length > 0) {
              await tx.upsertLorebookEntries(
                snapshot.payload.lorebookEntries.map((lb) => ({
                  ...lb,
                  sessionId: childSessionId
                }))
              );
            }
            const childRuntimeExports = await copyForkRuntimeExports(
              tx,
              snapshot,
              childSessionId
            );
            const {
              messages: displayMessages,
              boundary: childDisplayMessagesBoundary
            } = await copyForkDisplayMessages(
              tx,
              parentSessionId,
              childSessionId,
              snapshot
            );
            if (mediaStore) {
              const ids = collectMediaRefIds(snapshot.payload);
              for (const message of displayMessages)
                collectMediaRefIds(message, ids);
              for (const exp of childRuntimeExports) {
                collectMediaRefIds(exp.value, ids);
              }
              const presentIds = [];
              for (const mediaId of ids) {
                if (!await mediaStore.lookup(mediaId)) {
                  missingMediaIds.add(mediaId);
                  continue;
                }
                if (!await mediaStore.isReferencedBy(mediaId, parentSessionId)) {
                  throw new MediaReferenceForbiddenError();
                }
                presentIds.push(mediaId);
              }
              for (const mediaId of presentIds) {
                try {
                  await mediaStore.addRef(mediaId, childSessionId);
                } catch (err) {
                  throw new ForkMediaReferenceWriteError(mediaId, err);
                }
                if (await mediaStore.isReferencedBy(mediaId, childSessionId))
                  forkMediaIds.push(mediaId);
                else missingMediaIds.add(mediaId);
              }
            }
            const capturedSummaries = snapshot.payload.sessionSummaries;
            const capturedSummaryById = new Map(
              capturedSummaries.map(
                (summary) => [summary.id, summary]
              )
            );
            const capturedMessageSummaryIds = snapshot.payload.compactedMessageSummaryIds;
            const summaryIdMap = /* @__PURE__ */ new Map();
            const childSessionSummaries = [];
            const childCompactedMessageSummaryIds = {};
            let childMessagesCursor = "";
            if (snapshot.payload.messagesCursor !== "") {
              const parentMessages = await tx.listTurnMessages(parentSessionId);
              const cursorIdx = parentMessages.findIndex(
                (m) => m.id === snapshot.payload.messagesCursor
              );
              if (cursorIdx === -1) {
                throw new ForkCursorMissingError();
              }
              for (let i = 0; i <= cursorIdx; i++) {
                const m = parentMessages[i];
                let compactedAtTurnId;
                const capturedSummaryId = capturedMessageSummaryIds[m.id];
                if (capturedSummaryId !== void 0) {
                  const capturedSummary = capturedSummaryById.get(capturedSummaryId);
                  let childSummaryId = summaryIdMap.get(capturedSummary.id);
                  if (!childSummaryId) {
                    childSummaryId = randomUUID();
                    summaryIdMap.set(capturedSummary.id, childSummaryId);
                    const childSummary = {
                      ...capturedSummary,
                      id: childSummaryId,
                      sessionId: childSessionId
                    };
                    await tx.saveSessionSummary(childSummary);
                    childSessionSummaries.push(childSummary);
                  }
                  compactedAtTurnId = childSummaryId;
                }
                const childMessageId = randomUUID();
                const copy = {
                  ...m,
                  id: childMessageId,
                  sessionId: childSessionId,
                  compactedAtTurnId
                };
                await tx.appendTurnMessage(copy);
                if (compactedAtTurnId !== void 0) {
                  childCompactedMessageSummaryIds[childMessageId] = compactedAtTurnId;
                }
                childMessagesCursor = copy.id;
              }
            }
            const built = {
              id: randomUUID(),
              sessionId: childSessionId,
              turnId: snapshot.turnId,
              kind: "fork",
              parentId: snapshot.id,
              payload: {
                ...rebindSnapshotPayloadSession(
                  { ...snapshot.payload, pluginData: gamePluginData },
                  childSessionId
                ),
                suspensions: childSuspensions,
                stateSchemas: childStateSchemas,
                runtimeExports: childRuntimeExports,
                sessionSummaries: childSessionSummaries,
                compactedMessageSummaryIds: childCompactedMessageSummaryIds,
                messagesCursor: childMessagesCursor,
                displayMessagesBoundary: childDisplayMessagesBoundary
              },
              createdAt: now
            };
            await tx.saveSnapshot(built);
            return built;
          };
          const createChild = () => store.withTransaction(materializeChild);
          const result = parentSession.worldId ? await withWritableWorld(c, parentSession.worldId, createChild) : await createChild();
          if (result instanceof Response) return result;
          forkSnapshot = result;
        } catch (err) {
          if (mediaStore && forkMediaIds.length > 0) {
            await Promise.allSettled(
              forkMediaIds.map(
                (mediaId) => mediaStore.removeRef(mediaId, childSessionId)
              )
            );
          }
          if (err instanceof ForkCursorMissingError) {
            return c.json(
              errorBody("Snapshot cursor no longer exists in parent session", {
                code: "cursor_missing"
              }),
              409
            );
          }
          if (err instanceof ForkStateSchemaMissingError) {
            return c.json(
              errorBody("Snapshot state table definitions are unavailable", {
                code: "snapshot_schema_missing"
              }),
              409
            );
          }
          if (err instanceof ForkMediaReferenceWriteError) {
            logRequestError(c, "[snapshots] fork media reference failed", err);
            return c.json(
              errorBody("Failed to reference media for fork", {
                code: "fork_media_reference_failed"
              }),
              500
            );
          }
          if (err instanceof MediaReferenceForbiddenError) {
            return c.json(
              errorBody(
                "Parent session cannot access a referenced media asset",
                {
                  code: "media_reference_forbidden"
                }
              ),
              403
            );
          }
          throw err;
        }
        scheduleMemoryIngest(c.get("memorySystem"), childSessionId);
        const eventBus = c.get("eventBus");
        if (eventBus) {
          eventBus.emit({
            sessionIncarnation: publicIncarnationTag(
              `incarnation:${childIncarnationNonce}`
            ),
            id: randomUUID(),
            type: "event",
            topic: "session",
            sessionId: childSessionId,
            timestamp: now,
            payload: {
              _subTopic: "session",
              _subType: "state.snapshot.created",
              turnId: snapshot.turnId,
              snapshotId: forkSnapshot.id,
              kind: "fork",
              parentSnapshotId: snapshot.id
            }
          });
          eventBus.emit({
            sessionIncarnation: publicIncarnationTag(
              `incarnation:${childIncarnationNonce}`
            ),
            id: randomUUID(),
            type: "event",
            topic: "session",
            sessionId: childSessionId,
            timestamp: now,
            payload: {
              _subTopic: "session",
              _subType: "session.forked",
              parentSessionId,
              childSessionId,
              fromSnapshotId: snapshot.id,
              forkSnapshotId: forkSnapshot.id
            }
          });
        }
        return c.json(
          {
            sessionId: childSessionId,
            parentSessionId,
            fromSnapshotId: snapshot.id,
            forkSnapshotId: forkSnapshot.id,
            ownerToken: childOwner.token,
            missingMediaCount: missingMediaIds.size
          },
          201
        );
      });
    }
  });
});
export {
  snapshotRoutes
};
