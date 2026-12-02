import path from "node:path";
import { Hono } from "hono";
import { resolveUserResourceDirs } from "../../../lib/user-resource-dirs.js";
import { errorBody } from "../../../api-error.js";
import { withPackageMutation } from "./package-files.js";
import {
  unwrapPackageDirectory,
  validatePluginBundle
} from "./plugin-bundle.js";
import {
  collectUpload,
  errorResponse,
  isBlobLike,
  materializeEntries,
  readAllEntries,
  rejectByContentLength
} from "./shared.js";
const pluginInstallRoutes = new Hono();
pluginInstallRoutes.post("/plugin", async (c) => {
  try {
    const tooLarge = rejectByContentLength(c.req.header("content-length"));
    if (tooLarge) throw tooLarge;
    const form = await c.req.formData();
    const file = form.get("file");
    if (!isBlobLike(file)) {
      return c.json(errorBody('multipart field "file" is required'), 400);
    }
    const buffer = await collectUpload(file);
    const { entries, directory } = unwrapPackageDirectory(
      await readAllEntries(buffer, "/covel-plugin-install-sentinel")
    );
    const reservedPluginIds = c.get("reservedPluginIds") ?? /* @__PURE__ */ new Set();
    const summary = validatePluginBundle(entries, reservedPluginIds, directory);
    const root = resolveUserResourceDirs().plugins;
    const finalDir = path.join(root, summary.pluginId);
    await withPackageMutation(
      summary.pluginId,
      () => materializeEntries(finalDir, entries)
    );
    return c.json(
      {
        ok: true,
        kind: "plugin",
        id: summary.pluginId,
        restartRequired: true,
        hasServerCode: summary.hasServerCode
      },
      201
    );
  } catch (err) {
    const { status, body } = errorResponse(err);
    return c.json(body, status);
  }
});
export {
  pluginInstallRoutes
};
