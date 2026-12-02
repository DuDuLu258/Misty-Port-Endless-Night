import { isRecord } from "../../lib/is-record.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { MEDIA_PIN_REF_PREFIX } from "@covel/shared";
import { scanSessionMediaIds } from "../../routes/api/media-reference-scan.js";
function mediaMime(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".mp4":
      return "video/mp4";
    default:
      return "application/octet-stream";
  }
}
async function materializeMediaIndexWrites(options) {
  const out = [];
  const mediaRefs = [];
  const temporarySessionId = `${MEDIA_PIN_REF_PREFIX}${randomUUID()}`;
  try {
    for (const write of options.writes) {
      if (write.kind !== "media-index") {
        out.push(write);
        continue;
      }
      const importInfo = isRecord(write.value) ? write.value.import : void 0;
      const mediaPath = isRecord(importInfo) && typeof importInfo.path === "string" ? importInfo.path : void 0;
      if (!mediaPath || !options.mediaStore) {
        out.push(write);
        continue;
      }
      const bytes = await readFile(mediaPath);
      const ref = await options.mediaStore.put(
        bytes,
        mediaMime(mediaPath),
        {
          filename: path.basename(mediaPath),
          sourceId: write.source.id
        },
        { sessionId: temporarySessionId, pluginId: write.pluginId }
      );
      const importedRef = {
        temporarySessionId,
        id: ref.id,
        sessionId: options.sessionId,
        pluginId: write.pluginId
      };
      mediaRefs.push(importedRef);
      out.push({
        ...write,
        value: {
          ref,
          filename: path.basename(mediaPath),
          sourceId: write.source.id
        }
      });
    }
    return { writes: out, mediaRefs };
  } catch (error) {
    await releaseWorldDataMediaRefs({
      mediaStore: options.mediaStore,
      refs: mediaRefs
    });
    throw error;
  }
}
async function releaseWorldDataMediaRefs(options) {
  if (!options.mediaStore) return;
  for (const ref of options.refs) {
    try {
      await options.mediaStore.removeRef(ref.id, ref.temporarySessionId);
    } catch {
      console.warn(
        "[world-data] failed to release a temporary media reference"
      );
    }
  }
}
async function finalizeWorldDataMediaRefs(options) {
  if (!options.mediaStore) return;
  await options.mediaStore.claimAssets(
    options.refs.map((ref) => ({
      id: ref.id,
      sessionId: ref.sessionId,
      ...ref.pluginId === void 0 ? {} : { pluginId: ref.pluginId }
    }))
  );
  await releaseWorldDataMediaRefs(options);
}
const UNREF_SCAN_LIMIT_PER_SESSION = 2e5;
async function releaseUnusedSessionMediaRefs(options) {
  let scanned;
  try {
    scanned = await scanSessionMediaIds(
      options.store,
      options.sessionId,
      UNREF_SCAN_LIMIT_PER_SESSION
    );
  } catch {
    console.warn("[world-data] failed to scan a session's media references");
    return;
  }
  if (!scanned.complete) return;
  for (const mediaId of new Set(options.mediaIds)) {
    if (scanned.ids.has(mediaId)) continue;
    try {
      await options.mediaStore.removeRef(mediaId, options.sessionId);
    } catch {
    }
  }
}
export {
  finalizeWorldDataMediaRefs,
  materializeMediaIndexWrites,
  mediaMime,
  releaseUnusedSessionMediaRefs,
  releaseWorldDataMediaRefs
};
