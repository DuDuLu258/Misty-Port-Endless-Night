import { worldOperationLockId } from "../../../world-lifecycle.js";
import path from "node:path";
import { rm } from "node:fs/promises";
import { loadWorldForPublication } from "../../../world-data/publication.js";
import { Hono } from "hono";
import { resolveUserResourceDirs } from "../../../lib/user-resource-dirs.js";
import { parse as parseYaml } from "yaml";
import { errorBody } from "../../../api-error.js";
import {
  formatValidationErrors,
  validateWorldManifest
} from "@covel/shared";
import {
  SAFE_WORLD_ID_RE,
  SAFE_WORLD_ID_DESC
} from "../../../lib/validators.js";
import {
  assertNoReservedInstallFiles,
  collectUpload,
  errorResponse,
  httpError,
  isBlobLike,
  materializeEntries,
  readAllEntries,
  rejectByContentLength
} from "./shared.js";
import { requireAccess } from "../../../host-profile.js";
const worldInstallRoutes = new Hono();
function findWorldYaml(entries) {
  return entries.find((e) => e.relativePath === "world.yaml") ?? null;
}
function validateWorldBundle(entries, packageName) {
  assertNoReservedInstallFiles(entries);
  const yamlEntry = findWorldYaml(entries);
  if (!yamlEntry) {
    throw httpError(400, "world.yaml not found at zip root");
  }
  let raw;
  try {
    raw = parseYaml(yamlEntry.content.toString("utf-8"));
  } catch (parseErr) {
    throw httpError(
      400,
      `world.yaml parse error: ${parseErr.message}`
    );
  }
  const result = validateWorldManifest(raw, { ignoreUnknownRootFields: true });
  if (!result.valid) {
    throw httpError(
      400,
      `invalid world.yaml:
${formatValidationErrors(result.errors ?? [])}`
    );
  }
  const manifest = result.data;
  if (manifest.id === void 0) {
    if (!packageName || !SAFE_WORLD_ID_RE.test(packageName))
      throw httpError(
        400,
        `world.yaml has no \`id\`, and the package name "${packageName ?? ""}" cannot be one: add an \`id\` that matches ${SAFE_WORLD_ID_DESC}`
      );
    return { worldId: packageName, manifest };
  }
  if (typeof manifest.id !== "string" || !SAFE_WORLD_ID_RE.test(manifest.id)) {
    throw httpError(400, `world.yaml \`id\` must match ${SAFE_WORLD_ID_DESC}`);
  }
  return { worldId: manifest.id, manifest };
}
worldInstallRoutes.post("/world", async (c) => {
  const denied = requireAccess(c, "world.write");
  if (denied) return denied;
  try {
    const tooLarge = rejectByContentLength(c.req.header("content-length"));
    if (tooLarge) throw tooLarge;
    const form = await c.req.formData();
    const file = form.get("file");
    if (!isBlobLike(file)) {
      return c.json(errorBody('multipart field "file" is required'), 400);
    }
    const buffer = await collectUpload(file);
    const entries = await readAllEntries(
      buffer,
      "/covel-world-install-sentinel"
    );
    const fileName = "name" in file && typeof file.name === "string" ? path.parse(file.name).name : void 0;
    const summary = validateWorldBundle(entries, fileName);
    await activateWorldPackage(c, summary.worldId, entries);
    return c.json(
      {
        ok: true,
        kind: "world",
        id: summary.worldId,
        restartRequired: false
      },
      201
    );
  } catch (err) {
    const { status, body } = errorResponse(err);
    return c.json(body, status);
  }
});
async function activateWorldPackage(c, id, entries) {
  const root = resolveUserResourceDirs().worlds;
  const finalDir = path.join(root, id);
  await c.get("sessionLock").withLock(worldOperationLockId(id), async () => {
    if (await c.get("store").getWorld(id))
      throw httpError(409, "World already exists");
    await materializeEntries(finalDir, entries);
    try {
      const record = await loadWorldForPublication(finalDir, {
        source: "generated-file",
        storage: {
          scope: "server",
          backend: "file",
          path: root,
          durable: true
        }
      }).catch((error) => {
        throw httpError(
          400,
          error instanceof Error ? error.message : String(error)
        );
      });
      if (!await c.get("store").createWorld(record).catch(() => {
        throw httpError(
          500,
          "World activation failed; please retry the upload"
        );
      }))
        throw httpError(409, "World already exists");
    } catch (error) {
      await rm(finalDir, { recursive: true, force: true });
      throw error;
    }
  });
}
export {
  activateWorldPackage,
  validateWorldBundle,
  worldInstallRoutes
};
