import path from "node:path";
import { stat } from "node:fs/promises";
import { Hono } from "hono";
import { resolveUserResourceDirs } from "../../lib/user-resource-dirs.js";
import {
  buildPluginDetail,
  buildPluginSummary
} from "../../lib/plugin-descriptor.js";
import { errorBody, listBody, okBody } from "../../api-error.js";
import { withPackageMutation } from "./install/package-files.js";
import { cancelPackageUpdate } from "./install/package-updates.js";
import { errorResponse } from "./install/shared.js";
import {
  removePackageStaging,
  stagePackageRemoval
} from "./install/package-staging.js";
import { accessGuard } from "../../host-profile.js";
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/i;
const pluginRoutes = new Hono();
pluginRoutes.get("/", async (c) => {
  const registry = c.get("pluginRegistry");
  return c.json(
    listBody(
      [...registry.getAll().values()].map(
        (entry) => buildPluginSummary(entry, c.get("isPluginEntryPublished"))
      )
    )
  );
});
pluginRoutes.get("/:id", async (c) => {
  const registry = c.get("pluginRegistry");
  const id = c.req.param("id");
  const entry = registry.get(id);
  if (!entry) {
    return c.json(
      errorBody(`Plugin "${id}" not found`, { code: "plugin_not_found" }),
      404
    );
  }
  return c.json(buildPluginDetail(entry, c.get("isPluginEntryPublished")));
});
pluginRoutes.delete("/:id", accessGuard("host.files"), async (c) => {
  const id = c.req.param("id");
  if (!PLUGIN_ID_RE.test(id)) {
    return c.json(errorBody(`invalid plugin id: ${id}`), 400);
  }
  const entry = c.get("pluginRegistry").get(id);
  if (entry?.source === "builtin") {
    return c.json(errorBody(`cannot uninstall builtin plugin "${id}"`), 409);
  }
  const root = resolveUserResourceDirs().plugins;
  const finalDir = path.join(root, id);
  const rel = path.relative(root, finalDir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return c.json(errorBody("invalid plugin path"), 400);
  }
  try {
    await stat(finalDir);
  } catch {
    return c.json(errorBody(`plugin "${id}" is not installed`), 404);
  }
  try {
    await withPackageMutation(id, async () => {
      await cancelPackageUpdate(root, id);
      const staged = await stagePackageRemoval(finalDir);
      await removePackageStaging(staged.directory);
    });
  } catch (error) {
    const { status, body } = errorResponse(error);
    return c.json(body, status);
  }
  return c.json(okBody({ id, restartRequired: true }));
});
export {
  pluginRoutes
};
