import {
  worldWireRecordSchema,
  createSessionRequestSchema
} from "@covel/shared";
import {
  SAFE_WORLD_ID_RE,
  SAFE_SESSION_ID_RE,
  SAFE_WORLD_ID_DESC,
  SAFE_SESSION_ID_DESC
} from "../../../lib/validators.js";
const VALID_STATUSES = /* @__PURE__ */ new Set(["active", "paused", "ended"]);
const MAX_OVERRIDE_ENTRIES = 64;
const RUNTIME_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)?$/;
function isSessionStatus(value) {
  return VALID_STATUSES.has(value);
}
function parseCreateSessionBody(body) {
  const request = createSessionRequestSchema.safeParse(body);
  if (!request.success) return { ok: false, error: request.error.message };
  const loreOverride = worldWireRecordSchema.shape.lore.safeParse(
    body.loreOverride
  );
  if (!loreOverride.success) {
    return {
      ok: false,
      error: "loreOverride must be a string"
    };
  }
  const rawWorldId = typeof body.worldId === "string" ? body.worldId : void 0;
  if (rawWorldId !== void 0 && !SAFE_WORLD_ID_RE.test(rawWorldId)) {
    return {
      ok: false,
      error: `Invalid worldId: must match ${SAFE_WORLD_ID_DESC}`
    };
  }
  const rawId = typeof body.id === "string" && body.id.length > 0 ? body.id : void 0;
  if (rawId !== void 0 && !SAFE_SESSION_ID_RE.test(rawId)) {
    return {
      ok: false,
      error: `Invalid session id: must match ${SAFE_SESSION_ID_DESC}`
    };
  }
  const requestedPlugins = Array.isArray(body.plugins) ? body.plugins.filter(
    (pluginId) => typeof pluginId === "string"
  ) : [];
  if (body.excludedPlugins !== void 0 && (!Array.isArray(body.excludedPlugins) || body.excludedPlugins.some((id) => typeof id !== "string")))
    return { ok: false, error: "excludedPlugins must be a string array" };
  return {
    ok: true,
    excludedPlugins: body.excludedPlugins ?? [],
    worldId: rawWorldId,
    id: rawId,
    requestedPlugins,
    loreOverride: loreOverride.data
  };
}
function buildSessionPatchUpdates(body, now) {
  if (body.activePlugins !== void 0)
    return {
      ok: false,
      error: "Use the session plugin enable/disable routes to change plugin selection"
    };
  const updates = { updatedAt: now };
  if (body.status !== void 0) {
    if (typeof body.status !== "string" || !isSessionStatus(body.status)) {
      return {
        ok: false,
        error: `status must be one of: ${[...VALID_STATUSES].join(", ")}`
      };
    }
    updates.status = body.status;
  }
  if (body.runtimeModelOverrides !== void 0) {
    if (body.runtimeModelOverrides === null || typeof body.runtimeModelOverrides !== "object" || Array.isArray(body.runtimeModelOverrides)) {
      return { ok: false, error: "runtimeModelOverrides must be an object" };
    }
    const raw = body.runtimeModelOverrides;
    const rawEntries = Object.entries(raw);
    if (rawEntries.length > MAX_OVERRIDE_ENTRIES) {
      return {
        ok: false,
        error: `runtimeModelOverrides must have at most ${MAX_OVERRIDE_ENTRIES} entries (got ${rawEntries.length})`
      };
    }
    const cleaned = {};
    for (const [key, value] of rawEntries) {
      if (typeof key !== "string" || !RUNTIME_ID_PATTERN.test(key)) continue;
      if (typeof value !== "string" || value.length === 0) continue;
      cleaned[key] = value;
    }
    updates.runtimeModelOverrides = cleaned;
  }
  return { ok: true, updates };
}
export {
  buildSessionPatchUpdates,
  parseCreateSessionBody
};
