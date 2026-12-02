import { createHash } from "node:crypto";
import { EmbeddingModelChangedError } from "@covel/memory";
import { trimTrailingSlashes } from "@covel/shared";
import { supportsVector } from "@covel/store/vector";
import { getRequestLlmOptions } from "./request-llm-context.js";
function embeddingOptions(apiKeys) {
  return getRequestLlmOptions() ?? (apiKeys ? { envApiKeys: apiKeys } : {});
}
function embeddingRole(options) {
  return options.slotOverrides?.slotBindings?.embed ? "embed" : void 0;
}
function embeddingModelIdentity(target) {
  const endpoint = typeof target.baseUrl === "string" ? trimTrailingSlashes(target.baseUrl) : null;
  const routing = JSON.stringify([
    target.provider,
    target.model,
    endpoint,
    target.protocol,
    target.metadata?.embeddingFormat ?? "openai"
  ]);
  return `${target.provider}/${target.model}#${createHash("sha256").update(routing).digest("hex")}`;
}
function resolveEmbedding(ai, options) {
  return ai.gateway.resolveSlot(embeddingRole(options), {
    ...options,
    fallbackTag: "embedding"
  });
}
function embeddingConfiguration(target) {
  return {
    ...target.baseUrl ? { baseUrl: trimTrailingSlashes(target.baseUrl) } : {},
    protocol: target.protocol,
    embeddingFormat: target.metadata?.embeddingFormat
  };
}
async function probeDimension(ai, options, target) {
  const result = await ai.gateway.embed(
    {
      presetId: embeddingRole(options),
      values: ["covel-embed-probe"],
      expectedModelId: `${target.provider}/${target.model}`,
      expectedConfiguration: embeddingConfiguration(target)
    },
    options
  );
  const vector = result.embeddings[0];
  if (!Array.isArray(vector) || vector.length === 0)
    throw new Error("The embedding model returned an empty vector");
  return vector.length;
}
function createMemoryIndexControl(opts) {
  const { store, ai, apiKeys } = opts;
  const resolveConfigured = (options) => {
    try {
      return resolveEmbedding(ai, options);
    } catch {
      return null;
    }
  };
  return {
    configured() {
      const target = resolveConfigured(embeddingOptions(apiKeys));
      return target ? {
        modelId: embeddingModelIdentity(target),
        provider: target.provider,
        modelName: target.model
      } : null;
    },
    async configuredTarget() {
      if (!supportsVector(store)) return null;
      const options = embeddingOptions(apiKeys);
      const target = resolveEmbedding(ai, options);
      if (!target) return null;
      const dim = await probeDimension(ai, options, target);
      return store.ensureVectorModel({
        provider: target.provider,
        modelName: target.model,
        dim,
        modelId: embeddingModelIdentity(target)
      });
    }
  };
}
function createEmbeddingLockHelper(opts) {
  const { store, ai, apiKeys } = opts;
  const inflight = /* @__PURE__ */ new Map();
  const dimCache = /* @__PURE__ */ new Map();
  async function lockOnce(sessionId, options) {
    if (!supportsVector(store)) return null;
    const existing = await store.resolveSessionVectorTarget(sessionId);
    if (existing) return existing;
    let target;
    try {
      target = resolveEmbedding(ai, options);
    } catch {
      return null;
    }
    if (!target) return null;
    const modelId = embeddingModelIdentity(target);
    let dim = dimCache.get(modelId);
    if (dim === void 0) {
      try {
        dim = await probeDimension(ai, options, target);
        dimCache.set(modelId, dim);
      } catch (error) {
        console.warn(
          `[embedding-lock] embed probe failed: ${error instanceof Error ? error.message : String(error)}`
        );
        return null;
      }
    }
    const identity = {
      provider: target.provider,
      modelName: target.model,
      dim,
      modelId
    };
    const vectorTarget = await store.ensureVectorModel(identity);
    try {
      await store.lockSessionEmbeddingModel(sessionId, vectorTarget);
    } catch (error) {
      const reread = await store.resolveSessionVectorTarget(sessionId);
      if (reread) return reread;
      throw error;
    }
    return vectorTarget;
  }
  return async (sessionId) => {
    const pending = inflight.get(sessionId);
    if (pending) {
      await pending;
      return;
    }
    const promise = lockOnce(sessionId, embeddingOptions(apiKeys)).finally(
      () => {
        inflight.delete(sessionId);
      }
    );
    inflight.set(sessionId, promise);
    await promise;
  };
}
function createMemoryEmbed(opts) {
  return async (texts, context) => {
    const options = embeddingOptions(opts.apiKeys);
    const target = resolveEmbedding(opts.ai, options);
    if (!target || embeddingModelIdentity(target) !== context.modelId) {
      throw new EmbeddingModelChangedError(
        "Embedding configuration changed for this session; restore its locked model settings or rebuild its memory index."
      );
    }
    const result = await opts.ai.gateway.embed(
      {
        presetId: embeddingRole(options),
        values: [...texts],
        expectedModelId: `${target.provider}/${target.model}`,
        expectedConfiguration: embeddingConfiguration(target)
      },
      options
    );
    return result.embeddings.map((vector) => Float32Array.from(vector));
  };
}
export {
  createEmbeddingLockHelper,
  createMemoryEmbed,
  createMemoryIndexControl,
  embeddingModelIdentity
};
