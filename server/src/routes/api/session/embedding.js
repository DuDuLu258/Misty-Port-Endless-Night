import { supportsVector } from "@covel/store/vector";
async function withEmbeddingMetadata(store, session) {
  if (!supportsVector(store) || session.embeddingModelId == null) {
    return session;
  }
  try {
    const models = await store.listVectorModels();
    const match = models.find((m) => m.id === session.embeddingModelId);
    if (!match) return session;
    return {
      ...session,
      embedding: {
        modelId: match.modelId,
        provider: match.provider,
        modelName: match.modelName,
        dim: match.dim,
        lockedAt: session.embeddingLockedAt ?? null
      }
    };
  } catch {
    return session;
  }
}
async function decorateSessionList(store, sessions) {
  if (!supportsVector(store) || sessions.length === 0) {
    return sessions.slice();
  }
  const anyLocked = sessions.some((s) => s.embeddingModelId != null);
  if (!anyLocked) return sessions.slice();
  let models;
  try {
    models = await store.listVectorModels();
  } catch {
    return sessions.slice();
  }
  const byId = new Map(models.map((m) => [m.id, m]));
  return sessions.map((session) => {
    if (session.embeddingModelId == null) return session;
    const match = byId.get(session.embeddingModelId);
    if (!match) return session;
    return {
      ...session,
      embedding: {
        modelId: match.modelId,
        provider: match.provider,
        modelName: match.modelName,
        dim: match.dim,
        lockedAt: session.embeddingLockedAt ?? null
      }
    };
  });
}
export {
  decorateSessionList,
  withEmbeddingMetadata
};
