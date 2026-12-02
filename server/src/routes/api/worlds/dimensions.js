import { withWritableWorld } from "./mutation-guard.js";
import { Hono } from "hono";
import { stringify as stringifyYaml } from "yaml";
import { validateDimensions } from "@covel/shared";
import { errorBody, readJsonBody } from "../../../api-error.js";
import {
  editedWorldMetadata,
  notifyWorldDimensionsChanged
} from "./shared.js";
import { requireAccess } from "../../../host-profile.js";
const worldDimensionRoutes = new Hono();
worldDimensionRoutes.get("/:id/dimensions/export", async (c) => {
  const store = c.get("store");
  const id = c.req.param("id");
  const world = await store.getWorld(id);
  if (!world) {
    return c.json(errorBody("World not found"), 404);
  }
  const meta = world.metadata;
  const dimensions = meta?.dimensions ?? {};
  const format = c.req.query("format") ?? "yaml";
  if (format !== "yaml" && format !== "json") {
    return c.json(errorBody('Invalid format. Use "yaml" or "json".'), 400);
  }
  if (format === "json") {
    return c.json(dimensions, 200, {
      "Content-Disposition": `attachment; filename="${id}-dimensions.json"`
    });
  }
  const yaml = stringifyYaml(dimensions, { lineWidth: 120 });
  return c.text(yaml, 200, {
    "Content-Type": "application/x-yaml; charset=utf-8",
    "Content-Disposition": `attachment; filename="${id}-dimensions.yaml"`
  });
});
worldDimensionRoutes.post("/:id/dimensions/import", async (c) => {
  const denied = requireAccess(c, "world.write");
  if (denied) return denied;
  const store = c.get("store");
  const eventBus = c.get("eventBus");
  const id = c.req.param("id");
  const parsed = await readJsonBody(c);
  if (parsed instanceof Response) return parsed;
  const body = parsed.body;
  const dimensions = body.dimensions;
  if (!dimensions || typeof dimensions !== "object") {
    return c.json(errorBody("dimensions (object) is required"), 400);
  }
  const validation = validateDimensions(dimensions);
  if (!validation.valid) {
    return c.json(
      errorBody("Invalid dimensions", { details: validation.errors }),
      422
    );
  }
  return withWritableWorld(c, id, async (existing) => {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const updated = {
      ...existing,
      metadata: editedWorldMetadata(existing, {
        ...existing.metadata,
        dimensions: validation.data
      }),
      dimensions: validation.data,
      updatedAt: now
    };
    await store.upsertWorld(updated);
    await notifyWorldDimensionsChanged(
      store,
      eventBus,
      id,
      Object.keys(dimensions),
      now
    );
    return c.json(updated);
  });
});
export {
  worldDimensionRoutes
};
