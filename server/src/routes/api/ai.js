import { worldAuthoringFlight } from "../../authoring/flight.js";
import { worldGenerationDataContracts } from "../../world-data/portable-contract-data.js";
import { worldOperationLockId } from "../../world-lifecycle.js";
import { readdir, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { Hono } from "hono";
import { streamOwnedSSE } from "../../application-work.js";
import {
  createWorld,
  inspectGeneratedWorldPackage,
  writeWorldPackage,
  WorldPackageModifiedError,
  WorldPackageRecoveryError
} from "@covel/create";
import { worldRecordFromManifest } from "../../world-data/world-record.js";
import { BUILTIN_PLUGIN_PACKS } from "../../config/plugin-packs.js";
import {
  DEFAULT_LOCALE,
  readRuntimeEnv,
  WORLD_PACKAGE_CONTENT_KINDS,
  i18nTextSchema,
  resolveI18nText,
  worldWireRecordSchema
} from "@covel/shared";
import { rateLimiter } from "../../middleware/rate-limit.js";
import { loadWorldForPublication } from "../../world-data/publication.js";
import { errorBody, readJsonBody } from "../../api-error.js";
import { normalizeLocale } from "../../lib/validators.js";
import { resolveUserResourceDirs } from "../../lib/user-resource-dirs.js";
import { isWorldDeleting } from "../../world-lifecycle.js";
import {
  ownEditionManifest,
  worldSectionsOf
} from "../../world-data/world-sections.js";
import { parseIdleTimeoutMs } from "../../world-data/authoring-timeout.js";
import {
  requestAbortSignal,
  prefixedConsoleLogger,
  sameFileIdentity
} from "../../world-data/authoring-helpers.js";
import { orderedSend } from "../../lib/ordered-send.js";
import { requireAccess } from "../../host-profile.js";
const aiRoutes = new Hono();
function authoringUsage() {
  const total = {
    inputTokens: 0,
    outputTokens: 0,
    requests: 0
  };
  return {
    add(usage) {
      total.inputTokens += usage.inputTokens;
      total.outputTokens += usage.outputTokens;
      total.requests += 1;
    },
    /** The field of an event; empty when the model reported no tokens. */
    field() {
      return total.inputTokens + total.outputTokens > 0 ? { usage: { ...total } } : {};
    },
    describe: () => `tokens in=${total.inputTokens} out=${total.outputTokens} requests=${total.requests}`
  };
}
class WorldAuthoringConflictError extends Error {
}
function logAuthoringError(route, error) {
  if (error instanceof WorldAuthoringConflictError || error instanceof WorldPackageModifiedError)
    console.warn(`[ai/${route}] conflict:`, error.message);
  else console.error(`[ai/${route}] unexpected error:`, error);
}
function authoringErrorMessage(error) {
  if (error instanceof WorldAuthoringConflictError || error instanceof WorldPackageModifiedError || error instanceof WorldPackageRecoveryError || readRuntimeEnv().nodeEnv !== "production")
    return error instanceof Error ? error.message : String(error);
  return "Internal server error";
}
function partProgress(send) {
  const events = orderedSend(send);
  return {
    report(parts) {
      events.push({ type: "progress", phase: "generating", parts });
    },
    settled: events.settled,
    /**
     * Waits for the reports before an error is sent: a report that arrives
     * after the error would show the request as running again.
     */
    drained: () => events.settled().catch(() => void 0)
  };
}
function streamWorldAuthoring(c, label, run) {
  const signal = requestAbortSignal(c);
  return streamOwnedSSE(c, async (stream) => {
    const send = async (event) => {
      await stream.writeSSE({ data: JSON.stringify(event) });
    };
    const progress = partProgress(send);
    const usage = authoringUsage();
    try {
      signal.throwIfAborted();
      await send({ type: "progress", phase: "generating" });
      await run({ send, progress, usage, signal });
    } catch (err) {
      if (signal.aborted) throw err;
      logAuthoringError(label, err);
      await progress.drained();
      await send({ type: "error", message: authoringErrorMessage(err) });
    }
  });
}
const requireWorldGeneration = async (c, next) => {
  const denied = requireAccess(c, "world.generate");
  if (denied) return denied;
  await next();
};
function resolveSaveTarget(value) {
  if (value === void 0) return "server-file";
  return value === "server-file" || value === "server-store" || value === "return-only" ? value : null;
}
function storageMetadata(saveTarget, backend, worldsDir) {
  if (saveTarget === "server-file") {
    return {
      scope: "server",
      backend: "file",
      path: worldsDir,
      durable: true
    };
  }
  if (saveTarget === "server-store") {
    return {
      scope: "server",
      backend,
      durable: backend !== "memory"
    };
  }
  return {
    scope: "transient",
    backend: "response",
    durable: false
  };
}
function recordForStoreOnly(record, saveTarget) {
  const metadata = { ...record.metadata };
  delete metadata.source;
  delete metadata.worldDataPath;
  delete metadata.worldData;
  return {
    ...record,
    metadata: {
      ...metadata,
      source: saveTarget === "server-store" ? "server-store" : "generated"
    }
  };
}
function parseCreationBrief(value, availableContracts, availablePacks) {
  if (value === void 0) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "brief must be an object" };
  }
  const raw = value;
  const pack = raw.pack;
  if (pack !== void 0 && (typeof pack !== "string" || !availablePacks.includes(pack))) {
    return {
      error: `brief.pack must be one of ${availablePacks.join(", ")}`
    };
  }
  const content = raw.content;
  if (content !== void 0 && (!Array.isArray(content) || content.some(
    (item) => typeof item !== "string" || !WORLD_PACKAGE_CONTENT_KINDS.includes(
      item
    )
  ))) {
    return {
      error: `brief.content entries must be one of ${WORLD_PACKAGE_CONTENT_KINDS.join(", ")}`
    };
  }
  const contracts = raw.contracts;
  if (contracts !== void 0 && (!Array.isArray(contracts) || contracts.some(
    (item) => typeof item !== "string" || !availableContracts.includes(item)
  ))) {
    return {
      error: availableContracts.length ? `brief.contracts entries must be one of ${availableContracts.join(", ")}` : "brief.contracts is not supported: no active plugin offers generated content"
    };
  }
  const additionalInstructions = raw.additionalInstructions;
  if (additionalInstructions !== void 0 && typeof additionalInstructions !== "string") {
    return { error: "brief.additionalInstructions must be a string" };
  }
  if (typeof additionalInstructions === "string" && additionalInstructions.length > 2e3) {
    return {
      error: "brief.additionalInstructions must be 2000 characters or fewer"
    };
  }
  return {
    value: {
      ...typeof pack === "string" ? { pack } : {},
      ...Array.isArray(content) ? { content: [...new Set(content)] } : {},
      ...Array.isArray(contracts) ? { contracts: [...new Set(contracts)] } : {},
      ...typeof additionalInstructions === "string" ? { additionalInstructions: additionalInstructions.trim() } : {}
    }
  };
}
function withGeneratedPackageMetadata(record, packageContent) {
  if (!packageContent) return record;
  const embeddedLorebook = [
    ...packageContent.lorebook,
    ...packageContent.rules
  ];
  return {
    ...record,
    metadata: {
      ...record.metadata,
      ...packageContent.contractData?.length ? { contractData: packageContent.contractData } : {},
      ...embeddedLorebook.length > 0 ? { embeddedLorebook } : {},
      // The generator made this world, so the app may rewrite it. A package
      // on disk carries the same fact as its marker file.
      generated: true
    }
  };
}
aiRoutes.post(
  "/generate-world",
  requireWorldGeneration,
  rateLimiter({ max: 10 }),
  worldAuthoringFlight,
  async (c) => {
    const llm = c.get("llmAdapter");
    const store = c.get("store");
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const body = parsed.body;
    const concept = body.concept;
    if (typeof concept !== "string" || !concept.trim()) {
      return c.json(errorBody("concept (string) is required"), 400);
    }
    if (concept.length > 4e3) {
      return c.json(errorBody("concept must be 4000 characters or fewer"), 400);
    }
    const saveTarget = resolveSaveTarget(body.saveTarget);
    if (!saveTarget) {
      return c.json(
        errorBody(
          'saveTarget must be "server-file", "server-store", or "return-only"'
        ),
        400
      );
    }
    if (saveTarget !== "return-only") {
      const denied = requireAccess(c, "world.write");
      if (denied) return denied;
    }
    const contractWarnings = [];
    const dataContracts = await worldGenerationDataContracts(
      c.get("pluginRegistry"),
      (message) => contractWarnings.push(message)
    );
    const brief = parseCreationBrief(
      body.brief,
      dataContracts.map((item) => item.contract),
      BUILTIN_PLUGIN_PACKS.map((pack) => pack.id)
    );
    if (brief.error) {
      return c.json(errorBody(brief.error), 400);
    }
    const idleTimeout = parseIdleTimeoutMs(body.idleTimeoutMs);
    if (idleTimeout.error) {
      return c.json(errorBody(idleTimeout.error), 400);
    }
    const env = readRuntimeEnv();
    const worldsDir = resolveUserResourceDirs(env).worlds;
    return streamWorldAuthoring(
      c,
      "generate-world",
      async ({ send, progress, usage, signal }) => {
        const createOpts = {
          llm,
          existingWorldIds: [
            ...(await store.listWorlds()).map((world) => world.id),
            ...await readdir(worldsDir).catch(
              (error) => {
                if (error.code === "ENOENT") return [];
                throw error;
              }
            )
          ],
          concept: concept.trim(),
          model: typeof body.model === "string" ? body.model : void 0,
          locale: normalizeLocale(body.locale, DEFAULT_LOCALE),
          brief: brief.value,
          dataContracts,
          packs: BUILTIN_PLUGIN_PACKS,
          signal,
          idleTimeoutMs: idleTimeout.value,
          onProgress: progress.report,
          onUsage: usage.add,
          logger: prefixedConsoleLogger("createWorld")
        };
        const startMs = Date.now();
        const result = await createWorld(createOpts);
        await progress.settled();
        const elapsedMs = Date.now() - startMs;
        console.log(
          `[ai/generate-world] createWorld finished in ${elapsedMs}ms success=${result.success} id=${result.id} ${usage.describe()}`
        );
        if (!result.success) {
          console.error(
            `[ai/generate-world] generation failed after ${elapsedMs}ms:`,
            result.errors
          );
          await send({
            type: "error",
            message: result.errors?.join("\n") ?? "World generation failed",
            ...result.idleTimeout ? { code: "model_idle_timeout" } : {},
            ...usage.field()
          });
          return;
        }
        await send({ type: "progress", phase: "validating" });
        const metadata = {
          source: saveTarget === "server-file" ? "generated-file" : "generated",
          storage: storageMetadata(saveTarget, env.storeBackend, worldsDir)
        };
        const makeRecord = (loaded) => {
          const generated = withGeneratedPackageMetadata(
            loaded,
            result.packageContent
          );
          return saveTarget === "server-file" ? generated : recordForStoreOnly(generated, saveTarget);
        };
        const save = async () => {
          createOpts.signal.throwIfAborted();
          if (saveTarget !== "return-only" && await store.getWorld(result.id))
            throw new WorldAuthoringConflictError(
              `World already exists: ${result.id}`
            );
          const commit = async (record3) => {
            createOpts.signal.throwIfAborted();
            if (saveTarget !== "return-only" && !await store.createWorld(record3))
              throw new WorldAuthoringConflictError(
                `World already exists: ${record3.id}`
              );
          };
          if (saveTarget === "server-file") {
            let record3;
            await writeWorldPackage(worldsDir, result, {
              dataContracts,
              beforePublish: async (staging) => {
                record3 = makeRecord(
                  await loadWorldForPublication(staging, metadata)
                );
                createOpts.signal.throwIfAborted();
              },
              afterPublish: () => commit(record3)
            });
            return record3;
          }
          const record2 = makeRecord(
            worldRecordFromManifest(result.manifest, result.lore, {
              ...metadata,
              ...result.packageContent.characters.length ? { embeddedCharacters: result.packageContent.characters } : {}
            })
          );
          await commit(record2);
          return record2;
        };
        await send({ type: "progress", phase: "saving" });
        const record = saveTarget === "return-only" ? await save() : await c.get("sessionLock").withLock(worldOperationLockId(result.id), save);
        console.log(
          `[ai/generate-world] world generated: id=${record.id} saveTarget=${saveTarget}`
        );
        if (result.warnings.length > 0)
          console.warn(
            `[ai/generate-world] world ${record.id} generated with warnings:`,
            result.warnings
          );
        await send({
          type: "done",
          world: record,
          ...[...contractWarnings, ...result.warnings].length > 0 ? { warnings: [...contractWarnings, ...result.warnings] } : {},
          ...usage.field()
        });
      }
    );
  }
);
const REVISION_MAX_LENGTH = 2e3;
function revisableTarget(record) {
  if (record.metadata?.generated !== true) return null;
  return record.metadata.source === "server-store" ? "server-store" : "server-file";
}
const browserRevisionWorldSchema = worldWireRecordSchema.extend({
  name: i18nTextSchema,
  description: i18nTextSchema,
  lore: i18nTextSchema.optional()
});
function browserWorld(value, worldId) {
  const parsed = browserRevisionWorldSchema.safeParse(value);
  if (!parsed.success) return null;
  const record = parsed.data;
  if (record.id !== worldId || record.metadata?.generated !== true) return null;
  const locale = normalizeLocale(record.locale, DEFAULT_LOCALE);
  return {
    ...record,
    name: resolveI18nText(record.name, locale) ?? record.id,
    description: resolveI18nText(record.description, locale) ?? "",
    lore: record.lore === void 0 ? void 0 : resolveI18nText(record.lore, locale) ?? ""
  };
}
aiRoutes.post(
  "/revise-world",
  requireWorldGeneration,
  rateLimiter({ max: 10 }),
  worldAuthoringFlight,
  async (c) => {
    const llm = c.get("llmAdapter");
    const store = c.get("store");
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const body = parsed.body;
    const worldId = body.worldId;
    if (typeof worldId !== "string" || !worldId.trim()) {
      return c.json(errorBody("worldId (string) is required"), 400);
    }
    const instruction = body.instruction;
    if (typeof instruction !== "string" || !instruction.trim()) {
      return c.json(errorBody("instruction (string) is required"), 400);
    }
    if (instruction.length > REVISION_MAX_LENGTH) {
      return c.json(
        errorBody(
          `instruction must be ${REVISION_MAX_LENGTH} characters or fewer`
        ),
        400
      );
    }
    const idleTimeout = parseIdleTimeoutMs(body.idleTimeoutMs);
    if (idleTimeout.error) {
      return c.json(errorBody(idleTimeout.error), 400);
    }
    let existing;
    let saveTarget;
    if (Object.hasOwn(body, "world")) {
      const sent = browserWorld(body.world, worldId);
      if (!sent) {
        return c.json(errorBody("world must be a generated WorldRecord"), 400);
      }
      existing = sent;
      saveTarget = "return-only";
    } else {
      const stored = await store.getWorld(worldId);
      if (!stored) {
        return c.json(
          errorBody("World not found", { code: "world_not_found" }),
          404
        );
      }
      const target = revisableTarget(stored);
      if (!target) {
        return c.json(
          errorBody(
            "Only a world created in the app can be revised; edit the files of a world package instead",
            { code: "world_not_revisable" }
          ),
          409
        );
      }
      if (isWorldDeleting(stored)) {
        return c.json(
          errorBody("World deletion is in progress", {
            code: "world_deleting"
          }),
          409
        );
      }
      const denied = requireAccess(c, "world.write");
      if (denied) return denied;
      existing = stored;
      saveTarget = target;
    }
    const env = readRuntimeEnv();
    const worldsDir = resolveUserResourceDirs(env).worlds;
    const worldDir = path.join(worldsDir, existing.id);
    if (saveTarget === "server-file") {
      const state = await inspectGeneratedWorldPackage(worldDir);
      if (state.state === "unmarked") {
        return c.json(
          errorBody(
            "Only a world created in the app can be revised; edit the files of a world package instead",
            { code: "world_not_revisable" }
          ),
          409
        );
      }
      if (state.state === "modified") {
        return c.json(
          errorBody(
            new WorldPackageModifiedError(state.added, state.changed).message,
            {
              code: "world_package_modified",
              details: { added: state.added, changed: state.changed }
            }
          ),
          409
        );
      }
    }
    const packageIdentity = saveTarget === "server-file" ? await stat(worldDir) : void 0;
    const contractWarnings = [];
    const dataContracts = await worldGenerationDataContracts(
      c.get("pluginRegistry"),
      (message) => contractWarnings.push(message)
    );
    return streamWorldAuthoring(
      c,
      "revise-world",
      async ({ send, progress, usage, signal }) => {
        const ownLocale = normalizeLocale(existing.locale, DEFAULT_LOCALE);
        const generated = await createWorld({
          llm,
          concept: existing.description || existing.name,
          model: typeof body.model === "string" ? body.model : void 0,
          locale: ownLocale,
          dataContracts,
          revision: {
            current: await worldSectionsOf(
              existing,
              saveTarget === "server-file" ? worldDir : void 0
            ),
            instruction: instruction.trim()
          },
          signal,
          idleTimeoutMs: idleTimeout.value,
          onProgress: progress.report,
          onUsage: usage.add,
          logger: prefixedConsoleLogger("reviseWorld")
        });
        await progress.settled();
        if (!generated.success) {
          console.error("[ai/revise-world] revision failed:", generated.errors);
          await send({
            type: "error",
            message: generated.errors?.join("\n") ?? "World revision failed",
            ...generated.idleTimeout ? { code: "model_idle_timeout" } : {},
            ...usage.field()
          });
          return;
        }
        const result = {
          ...generated,
          manifest: ownEditionManifest(generated.manifest, ownLocale)
        };
        await send({ type: "progress", phase: "validating" });
        const metadata = {
          source: saveTarget === "server-file" ? "generated-file" : "generated",
          storage: storageMetadata(saveTarget, env.storeBackend, worldsDir)
        };
        const save = async () => {
          signal.throwIfAborted();
          if (saveTarget !== "return-only") {
            const current = await store.getWorld(existing.id);
            if (!current || isWorldDeleting(current) || !isDeepStrictEqual(current, existing))
              throw new WorldAuthoringConflictError(
                "World changed during revision; reload it and try again"
              );
            if (packageIdentity) {
              const currentPackage = await stat(worldDir).catch(
                () => void 0
              );
              if (!sameFileIdentity(currentPackage, packageIdentity))
                throw new WorldAuthoringConflictError(
                  "World package changed during revision; reload it and try again"
                );
            }
          }
          const commit = async (loaded) => {
            const revised = withGeneratedPackageMetadata(
              loaded,
              result.packageContent
            );
            const record2 = {
              ...saveTarget === "server-file" ? revised : recordForStoreOnly(revised, saveTarget),
              createdAt: existing.createdAt
            };
            if (saveTarget === "return-only") return record2;
            await store.upsertWorld(record2);
            return record2;
          };
          if (saveTarget === "server-file") {
            signal.throwIfAborted();
            let saved;
            let loaded;
            await writeWorldPackage(worldsDir, result, {
              replace: true,
              dataContracts,
              beforePublish: async (staging) => {
                loaded = await loadWorldForPublication(staging, metadata);
                signal.throwIfAborted();
              },
              afterPublish: async () => {
                saved = await commit(loaded);
              }
            });
            return saved;
          }
          return commit(
            worldRecordFromManifest(result.manifest, result.lore, {
              ...metadata,
              ...result.packageContent.characters.length ? { embeddedCharacters: result.packageContent.characters } : {}
            })
          );
        };
        await send({ type: "progress", phase: "saving" });
        signal.throwIfAborted();
        const record = saveTarget === "return-only" ? await save() : await c.get("sessionLock").withLock(worldOperationLockId(existing.id), save);
        console.log(
          `[ai/revise-world] world revised: id=${record.id} saveTarget=${saveTarget} ${usage.describe()}`
        );
        await send({
          type: "done",
          world: record,
          ...[...contractWarnings, ...result.warnings].length > 0 ? { warnings: [...contractWarnings, ...result.warnings] } : {},
          ...usage.field()
        });
      }
    );
  }
);
export {
  aiRoutes
};
