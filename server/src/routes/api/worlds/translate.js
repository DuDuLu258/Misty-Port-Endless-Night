import { loadWorldForPublication } from "../../../world-data/publication.js";
import { worldAuthoringFlight } from "../../../authoring/flight.js";
import { cp, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import {
  inspectGeneratedWorldPackage,
  recordGeneratedWorldFiles,
  publishWorldPackage
} from "@covel/create";
import {
  WORLD_EDITIONS_KEY,
  readRuntimeEnv,
  canonicalizeLocale,
  isKnownLocale
} from "@covel/shared";
import {
  classifyApiError,
  errorBody,
  logRequestError,
  readJsonBody
} from "../../../api-error.js";
import { streamOwnedSSE } from "../../../application-work.js";
import {
  requestAbortSignal,
  sameFileIdentity
} from "../../../world-data/authoring-helpers.js";
import { orderedSend } from "../../../lib/ordered-send.js";
import { resolveUserResourceDirs } from "../../../lib/user-resource-dirs.js";
import { rateLimiter } from "../../../middleware/rate-limit.js";
import { parseIdleTimeoutMs } from "../../../world-data/authoring-timeout.js";
import { writeWorldTranslations } from "../../../world-data/locale-tooling.js";
import { resolveWorldRoot } from "../../../world-data/session-import/utils.js";
import {
  ensureWorldEdition,
  prepareWorldTranslation,
  untranslatedWorldTexts
} from "../../../world-data/translate-world.js";
import {
  isWorldDeleting,
  worldOperationLockId
} from "../../../world-lifecycle.js";
import { preserveWorldProvenance } from "../../../world-seed-loader.js";
import { requireAccess } from "../../../host-profile.js";
const worldTranslateRoutes = new Hono();
function inside(parent, child) {
  const relative = path.relative(parent, child);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}
function withNewEdition(loaded, current, locale) {
  const next = preserveWorldProvenance(loaded, current);
  const editions = loaded.metadata?.[WORLD_EDITIONS_KEY];
  const currentTexts = current.metadata?.localizedText;
  const loadedTexts = loaded.metadata?.localizedText;
  const localizedText = { ...currentTexts };
  for (const field of ["name", "description", "lore"]) {
    const translated = loadedTexts?.[field]?.[locale];
    if (translated !== void 0)
      localizedText[field] = { ...localizedText[field], [locale]: translated };
  }
  return {
    ...next,
    metadata: {
      ...next.metadata,
      localizedText: {
        ...next.metadata?.localizedText,
        ...localizedText
      },
      ...editions === void 0 ? {} : { [WORLD_EDITIONS_KEY]: editions }
    },
    updatedAt: loaded.updatedAt
  };
}
worldTranslateRoutes.post(
  "/:id/translate",
  async (c, next) => {
    const denied = requireAccess(c, "world.generate") ?? requireAccess(c, "world.write");
    if (denied) return denied;
    await next();
  },
  rateLimiter({ max: 10 }),
  worldAuthoringFlight,
  async (c) => {
    const store = c.get("store");
    const worldId = c.req.param("id");
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const locale = typeof parsed.body.locale === "string" ? canonicalizeLocale(parsed.body.locale) : void 0;
    if (!locale || !isKnownLocale(locale)) {
      return c.json(errorBody("locale must be a language tag"), 400);
    }
    const idleTimeout = parseIdleTimeoutMs(parsed.body.idleTimeoutMs);
    if (idleTimeout.error) {
      return c.json(errorBody(idleTimeout.error), 400);
    }
    const world = await store.getWorld(worldId);
    if (!world) {
      return c.json(
        errorBody("World not found", { code: "world_not_found" }),
        404
      );
    }
    if (isWorldDeleting(world)) {
      return c.json(
        errorBody("World deletion is in progress", { code: "world_deleting" }),
        409
      );
    }
    const real = (target) => realpath(target).catch(() => target);
    const userWorlds = await real(resolveUserResourceDirs().worlds);
    const worldDir = await resolveWorldRoot(worldId, c.get("worldsDirs") ?? []);
    if (!worldDir || !inside(userWorlds, await real(worldDir))) {
      return c.json(
        errorBody(
          "Only a world package in the user world directory can be translated here",
          { code: "world_not_translatable" }
        ),
        409
      );
    }
    const packagePath = await realpath(worldDir);
    const packageIdentity = await stat(packagePath);
    if ((await untranslatedWorldTexts(worldDir, locale)).units.length === 0) {
      return c.json(
        errorBody("The world already has this language", {
          code: "world_already_translated"
        }),
        409
      );
    }
    const llm = c.get("llmAdapter");
    return streamOwnedSSE(c, async (stream) => {
      const send = async (event) => {
        await stream.writeSSE({ data: JSON.stringify(event) });
      };
      try {
        const signal = requestAbortSignal(c);
        const progress = orderedSend(send);
        const result = await prepareWorldTranslation({
          worldDir,
          locale,
          llm,
          ...typeof parsed.body.model === "string" ? { model: parsed.body.model } : {},
          signal,
          idleTimeoutMs: idleTimeout.value,
          onProgress: (step, done, total) => progress.push({ type: "progress", step, done, total })
        });
        await progress.settled();
        signal.throwIfAborted();
        if (result.translated === 0) {
          await send({
            type: "error",
            message: result.failed[0]?.reason ?? "The model returned no translation"
          });
          return;
        }
        const record = await c.get("sessionLock").withLock(worldOperationLockId(worldId), async () => {
          const current = await store.getWorld(worldId);
          if (!current || isWorldDeleting(current) || current.createdAt !== world.createdAt) {
            return void 0;
          }
          const currentRoot = await resolveWorldRoot(
            worldId,
            c.get("worldsDirs") ?? []
          );
          const currentPath = currentRoot ? await realpath(currentRoot).catch(() => void 0) : void 0;
          if (currentPath !== packagePath) return void 0;
          const identity = await stat(currentPath).catch(() => void 0);
          if (!sameFileIdentity(identity, packageIdentity)) return void 0;
          signal.throwIfAborted();
          const pristine = (await inspectGeneratedWorldPackage(packagePath)).state === "pristine";
          const staging = await mkdtemp(
            path.join(userWorlds, ".covel-translate-")
          );
          try {
            await cp(packagePath, staging, {
              recursive: true,
              verbatimSymlinks: true
            });
            const written = await writeWorldTranslations(
              staging,
              locale,
              result.translations
            );
            const edition = await ensureWorldEdition(staging, locale);
            if (pristine)
              await recordGeneratedWorldFiles(staging, [
                ...written,
                ...edition ? [edition] : []
              ]);
            const loaded = await loadWorldForPublication(staging);
            const next = withNewEdition(loaded, current, locale);
            signal.throwIfAborted();
            await publishWorldPackage(staging, packagePath, {
              replace: true,
              afterPublish: () => store.upsertWorld(next)
            });
            return next;
          } finally {
            await rm(staging, { recursive: true, force: true });
          }
        });
        if (!record) {
          await send({
            type: "error",
            message: "The world was deleted or replaced while it was translated"
          });
          return;
        }
        console.log(
          `[worlds/translate] ${worldId} \u2192 ${locale}: ${result.translated}/${result.total} text(s), ${result.failed.length} failed`
        );
        await send({
          type: "done",
          world: record,
          total: result.total,
          translated: result.translated,
          failed: result.failed.length
        });
      } catch (err) {
        logRequestError(c, "[worlds/translate] unexpected error", err);
        const { body } = classifyApiError(
          err,
          readRuntimeEnv().nodeEnv !== "production"
        );
        await send({ type: "error", message: body.error });
      }
    });
  }
);
export {
  worldTranslateRoutes
};
