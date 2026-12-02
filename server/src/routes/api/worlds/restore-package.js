import { Hono } from "hono";
import { errorBody } from "../../../api-error.js";
import { resolveWorldRoot } from "../../../world-data/session-import/utils.js";
import { describeWorldChange } from "../../../world-file-watcher.js";
import {
  loadSingleWorld,
  preserveWorldProvenance
} from "../../../world-seed-loader.js";
import { withWritableWorld } from "./mutation-guard.js";
import {
  isPackageWorld,
  notifyWorldDimensionsChanged
} from "./shared.js";
import { requireAccess } from "../../../host-profile.js";
import { withWorldPackageUpdate } from "./package-update.js";
const worldRestorePackageRoutes = new Hono();
worldRestorePackageRoutes.post("/:id/restore-package", async (c) => {
  const denied = requireAccess(c, "world.write");
  if (denied) return denied;
  const store = c.get("store");
  const id = c.req.param("id");
  return withWritableWorld(c, id, async (existing) => {
    if (!isPackageWorld(existing))
      return c.json(
        errorBody("This world was not installed from a package", {
          code: "world_not_from_package"
        }),
        409
      );
    const root = await resolveWorldRoot(id, c.get("worldsDirs") ?? []);
    if (!root)
      return c.json(
        errorBody("The package of this world is not in a worlds directory", {
          code: "world_package_missing"
        }),
        409
      );
    const loaded = await loadSingleWorld(root);
    if (!loaded || loaded.id !== id)
      return c.json(
        errorBody(
          "The package of this world cannot be read; the edited world stays",
          { code: "world_package_invalid" }
        ),
        422
      );
    const { packageModified: _edited, ...metadata } = existing.metadata ?? {};
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const restored = {
      ...preserveWorldProvenance(loaded, { ...existing, metadata }),
      updatedAt: now
    };
    const change = describeWorldChange(existing, restored);
    await store.upsertWorld(restored);
    await notifyWorldDimensionsChanged(
      store,
      c.get("eventBus"),
      id,
      change.dimensionKeys,
      now
    );
    return c.json(
      await withWorldPackageUpdate(restored, c.get("worldsDirs") ?? [])
    );
  });
});
export {
  worldRestorePackageRoutes
};
