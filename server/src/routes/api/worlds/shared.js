import { isRecord } from "../../../lib/is-record.js";
import { publicSessionIncarnation } from "../session/session-guard.js";
import { validateDimensions } from "@covel/shared";
import { errorBody } from "../../../api-error.js";
import { withoutWorldDeletion } from "../../../world-lifecycle.js";
function isPackageWorld(world) {
  const { source, packageManaged } = world.metadata ?? {};
  return packageManaged === true || source === "file" || source === "generated-file";
}
function editedWorldMetadata(existing, metadata) {
  return {
    ...metadata,
    ...isPackageWorld(existing) ? { packageModified: true } : {}
  };
}
function resolveWorldMetadata(body, existingMetadata) {
  const hasMetadataPatch = Object.prototype.hasOwnProperty.call(
    body,
    "metadata"
  );
  if (hasMetadataPatch && body.metadata !== void 0 && !isRecord(body.metadata)) {
    return {
      error: {
        status: 400,
        body: errorBody("metadata must be an object when provided")
      }
    };
  }
  const metadataPatch = isRecord(body.metadata) ? withoutWorldDeletion(body.metadata) : void 0;
  const hasTopLevelDimensions = Object.prototype.hasOwnProperty.call(
    body,
    "dimensions"
  );
  const hasMetadataDimensions = metadataPatch !== void 0 && Object.prototype.hasOwnProperty.call(metadataPatch, "dimensions");
  const rawDimensions = hasTopLevelDimensions ? body.dimensions : metadataPatch?.dimensions;
  if ((hasTopLevelDimensions || hasMetadataDimensions) && !isRecord(rawDimensions)) {
    return {
      error: {
        status: 400,
        body: errorBody("dimensions must be an object when provided")
      }
    };
  }
  const mergedMetadata = {
    ...existingMetadata,
    ...metadataPatch
  };
  if (existingMetadata !== void 0) {
    for (const key of ["source", "storage", "packageDigest"]) {
      if (Object.hasOwn(existingMetadata, key))
        mergedMetadata[key] = existingMetadata[key];
      else delete mergedMetadata[key];
    }
  }
  if (hasTopLevelDimensions || hasMetadataDimensions) {
    const validation = validateDimensions(rawDimensions);
    if (!validation.valid) {
      return {
        error: {
          status: 422,
          body: errorBody("Invalid dimensions", { details: validation.errors })
        }
      };
    }
    const normalizedDimensions = validation.data;
    mergedMetadata.dimensions = normalizedDimensions;
    return {
      metadata: Object.keys(mergedMetadata).length > 0 ? mergedMetadata : void 0,
      changedDimensionKeys: Object.keys(normalizedDimensions)
    };
  }
  return {
    metadata: Object.keys(mergedMetadata).length > 0 ? mergedMetadata : void 0
  };
}
async function notifyWorldDimensionsChanged(store, eventBus, worldId, changedKeys, now) {
  if (changedKeys.length === 0) return;
  const sessions = await store.listSessions();
  for (const session of sessions.filter((s) => s.worldId === worldId)) {
    eventBus.emit({
      id: crypto.randomUUID(),
      type: "event",
      topic: "system",
      payload: {
        _subTopic: "system",
        _subType: "world.dimensions.changed",
        worldId,
        changedKeys: [...changedKeys]
      },
      sessionId: session.id,
      sessionIncarnation: publicSessionIncarnation(session),
      timestamp: now
    });
  }
}
export {
  editedWorldMetadata,
  isPackageWorld,
  notifyWorldDimensionsChanged,
  resolveWorldMetadata
};
