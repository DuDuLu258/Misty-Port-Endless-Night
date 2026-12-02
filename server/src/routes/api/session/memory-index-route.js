import { supportsVector } from "@covel/store/vector";
import { errorBody } from "../../../api-error.js";
import { withMemoryIngestLock } from "../../../lib/memory-ingest-lock.js";
import { rateLimiter } from "../../../middleware/rate-limit.js";
import { scheduleMemoryIngest } from "../commit-execution.js";
import { resolveSessionParam } from "./session-guard.js";
const UNAVAILABLE = {
  available: false,
  locked: null,
  configured: null,
  stale: false
};
async function memoryIndexStatus(store, control, session) {
  if (!control || !supportsVector(store)) return UNAVAILABLE;
  const target = await store.resolveSessionVectorTarget(session.id);
  const configured = control.configured();
  let locked = null;
  if (target) {
    const model = (await store.listVectorModels()).find(
      (row) => row.id === target.modelRegistryId
    );
    locked = {
      provider: model?.provider ?? "",
      modelName: model?.modelName ?? target.modelId,
      dim: target.dim,
      lockedAt: session.embeddingLockedAt ?? null
    };
  }
  return {
    available: true,
    locked,
    configured: configured ? { provider: configured.provider, modelName: configured.modelName } : null,
    stale: target !== null && configured?.modelId !== target.modelId
  };
}
function registerSessionMemoryIndexRoutes(routes) {
  routes.get("/:id/memory-index", async (c) => {
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    return c.json(
      await memoryIndexStatus(
        c.get("store"),
        c.get("memoryIndex"),
        guard.session
      )
    );
  });
  routes.post(
    "/:id/memory-index/rebuild",
    rateLimiter({ max: 10 }),
    async (c) => {
      const guard = await resolveSessionParam(c);
      if (!guard.ok) return guard.response;
      const store = c.get("store");
      const control = c.get("memoryIndex");
      if (!control || !supportsVector(store)) {
        return c.json(
          errorBody("This server keeps no vector memory index", {
            code: "memory_index_unavailable"
          }),
          409
        );
      }
      const sessionId = guard.session.id;
      let target;
      try {
        target = await control.configuredTarget();
      } catch (error) {
        return c.json(
          errorBody("The embedding model did not answer", {
            code: "embedding_unavailable",
            details: {
              reason: error instanceof Error ? error.message : String(error)
            }
          }),
          502
        );
      }
      const reset = await withMemoryIngestLock(c, sessionId, async () => {
        const live = await store.getSession(sessionId);
        if (!live || live.createdAt !== guard.session.createdAt) return null;
        const current = await store.resolveSessionVectorTarget(sessionId);
        return store.resetSessionVectorIndex({
          sessionId,
          expectedSessionCreatedAt: live.createdAt,
          expectedModelRegistryId: current?.modelRegistryId ?? null,
          target
        });
      });
      if (reset === null) {
        return c.json(
          errorBody("Session was replaced while the request was waiting", {
            code: "session_incarnation_changed"
          }),
          409
        );
      }
      if (!reset) {
        return c.json(
          errorBody("The memory index changed while it was being rebuilt", {
            code: "memory_index_changed"
          }),
          409
        );
      }
      scheduleMemoryIngest(c.get("memorySystem"), sessionId);
      const session = await store.getSession(sessionId) ?? guard.session;
      return c.json(await memoryIndexStatus(store, control, session));
    }
  );
}
export {
  registerSessionMemoryIndexRoutes
};
