import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { MEDIA_PIN_REF_PREFIX } from "@covel/shared";
import {
  getMediaTokenSecret,
  verifyMediaToken
} from "../../middleware/media-token.js";
import { checkSessionOwner } from "./session/session-guard.js";
import { hostProfileOf, requireAccess } from "../../host-profile.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
import { rateLimiter, singleFlight } from "../../middleware/rate-limit.js";
import { errorBody } from "../../api-error.js";
import {
  DEFAULT_SCAN_LIMIT_PER_SESSION,
  scanMediaReferences
} from "./media-reference-scan.js";
import {
  MEDIA_LIBRARY_TOKEN_SCOPE,
  isMediaLibraryAvailable,
  registerMediaLibraryRoutes
} from "./media-library.js";
const mediaRoutes = new Hono();
const STREAM_THRESHOLD_BYTES = 1 * 1024 * 1024;
function jsonError(code, message, status) {
  return new Response(JSON.stringify(errorBody(message, { code })), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const SVG_MIME = "image/svg+xml";
function sniffImageMime(bytes) {
  const startsWith = (sig, at = 0) => sig.every((b, i) => bytes[at + i] === b);
  if (startsWith([137, 80, 78, 71])) return "image/png";
  if (startsWith([255, 216, 255])) return "image/jpeg";
  if (startsWith([71, 73, 70, 56])) return "image/gif";
  if (startsWith([82, 73, 70, 70]) && startsWith([87, 69, 66, 80], 8))
    return "image/webp";
  if (startsWith([102, 116, 121, 112, 97, 118, 105], 4))
    return "image/avif";
  if (startsWith([66, 77])) return "image/bmp";
  return void 0;
}
function normalizeMimeType(value) {
  return value.split(";", 1)[0].trim().toLowerCase();
}
mediaRoutes.post("/", rateLimiter({ max: 10 }), async (c) => {
  const mediaStore = c.get("mediaStore");
  if (!mediaStore) {
    return jsonError("unavailable", "media store not configured", 503);
  }
  const sessionId = c.req.query("sessionId");
  if (!sessionId) {
    return jsonError(
      "invalid_request",
      "sessionId query param is required",
      400
    );
  }
  const initialSession = await c.get("store").getSession(sessionId);
  if (!initialSession) {
    return jsonError("not_found", `session ${sessionId} not found`, 404);
  }
  const denied = checkSessionOwner(c, initialSession);
  if (denied) return denied;
  const mime = normalizeMimeType(c.req.header("content-type") ?? "");
  if (!mime.startsWith("image/")) {
    return jsonError(
      "invalid_request",
      "only image/* uploads are accepted",
      400
    );
  }
  if (mime === SVG_MIME) {
    return jsonError(
      "invalid_request",
      "image/svg+xml uploads are not accepted",
      400
    );
  }
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.byteLength === 0) {
    return jsonError("invalid_request", "empty upload body", 400);
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    return jsonError(
      "limit_exceeded",
      "image exceeds the 20 MB upload limit",
      400
    );
  }
  const sniffed = sniffImageMime(bytes);
  if (!sniffed) {
    return jsonError(
      "invalid_request",
      "the body is not a PNG, JPEG, GIF, WebP, AVIF or BMP image",
      400
    );
  }
  const pin = `${MEDIA_PIN_REF_PREFIX}${randomUUID()}`;
  const ref = await mediaStore.put(bytes, sniffed, void 0, {
    sessionId: pin
  });
  try {
    return await withLockedSessionMutation({
      c,
      store: c.get("store"),
      sessionLock: c.get("sessionLock"),
      sessionId,
      expectedSession: initialSession,
      allowedStatuses: ["active"],
      mutate: async () => {
        await mediaStore.claimAssets([{ id: ref.id, sessionId }]);
        return c.json({ id: ref.id, mime: ref.mime, size: ref.size }, 201);
      }
    });
  } finally {
    await mediaStore.removeRef(ref.id, pin).catch((error) => {
      console.warn(
        "[media] failed to release a temporary media reference:",
        error instanceof Error ? error.message : String(error)
      );
    });
  }
});
const ABANDONED_MEDIA_PIN_MAX_AGE_MS = 24 * 60 * 60 * 1e3;
function optionalBoolean(value) {
  if (value === void 0) return void 0;
  if (typeof value !== "boolean") {
    throw new Error("expected boolean");
  }
  return value;
}
function optionalNonNegativeNumber(value) {
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("expected non-negative number");
  }
  return value;
}
function optionalPositiveInteger(value) {
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error("expected positive integer");
  }
  return value;
}
mediaRoutes.post("/cleanup", singleFlight(), async (c) => {
  const denied = requireAccess(c, "media.cleanup");
  if (denied) return denied;
  if (!hostProfileOf(c).retention.mediaCleanup) {
    return jsonError("forbidden", "cleanup endpoint disabled", 403);
  }
  const store = c.get("store");
  const mediaStore = c.get("mediaStore");
  if (!mediaStore) {
    return jsonError("unavailable", "media store not configured", 503);
  }
  let body = {};
  try {
    const parsed = await c.req.json().catch(() => ({}));
    if (parsed && typeof parsed === "object")
      body = parsed;
  } catch {
    return jsonError("invalid_request", "invalid cleanup request body", 400);
  }
  let policy;
  let scanLimit;
  try {
    const dryRun = optionalBoolean(body.dryRun) ?? true;
    policy = {
      dryRun,
      expireRefs: {
        sessionIdPrefix: MEDIA_PIN_REF_PREFIX,
        maxAgeMs: ABANDONED_MEDIA_PIN_MAX_AGE_MS
      },
      ...body.maxAgeMs === void 0 ? {} : { maxAgeMs: optionalNonNegativeNumber(body.maxAgeMs) },
      ...body.maxBytes === void 0 ? {} : { maxBytes: optionalNonNegativeNumber(body.maxBytes) },
      ...body.keepRecentBytes === void 0 ? {} : { keepRecentBytes: optionalNonNegativeNumber(body.keepRecentBytes) }
    };
    scanLimit = optionalPositiveInteger(body.scanLimit) ?? DEFAULT_SCAN_LIMIT_PER_SESSION;
  } catch {
    return jsonError(
      "invalid_request",
      "cleanup policy values must be boolean / non-negative numbers / positive integer for scanLimit",
      400
    );
  }
  if (policy.dryRun === false) {
    const confirm = c.req.header("x-confirm-cleanup");
    if (confirm !== "yes") {
      return jsonError(
        "invalid_request",
        "confirmation header missing: set X-Confirm-Cleanup: yes for destructive runs",
        400
      );
    }
  }
  try {
    const scan = await scanMediaReferences(store, mediaStore, {
      maxScanRowsPerSession: scanLimit
    });
    if (scan.limitExceeded) {
      return jsonError(
        "limit_exceeded",
        `scan limit exceeded for session ${scan.limitExceededSessionId ?? "<unknown>"} (>${scanLimit} rows); raise scanLimit or shrink scope`,
        400
      );
    }
    const result = await mediaStore.cleanup(
      new Set(scan.usedBy.keys()),
      policy
    );
    return new Response(JSON.stringify({ ok: true, policy, result }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  } catch {
    return jsonError("internal", "media cleanup failed", 500);
  }
});
registerMediaLibraryRoutes(mediaRoutes);
mediaRoutes.get("/:id", async (c) => {
  const id = c.req.param("id");
  const token = c.req.query("token");
  if (!id || typeof id !== "string" || id.length === 0) {
    return jsonError("invalid_request", "media id is required", 400);
  }
  if (!token || typeof token !== "string") {
    return jsonError(
      "invalid_request",
      "token query parameter is required",
      400
    );
  }
  let secret;
  try {
    secret = getMediaTokenSecret();
  } catch {
    return jsonError("internal", "media token signing is not configured", 500);
  }
  const verdict = verifyMediaToken(token, id, secret);
  if (!verdict.ok) {
    return jsonError("invalid_token", `token ${verdict.reason}`, 401);
  }
  const store = c.get("mediaStore");
  if (!store) {
    return jsonError("unavailable", "media store not configured", 503);
  }
  let lookup;
  try {
    lookup = await store.lookup(id);
  } catch {
    return jsonError("internal", "media lookup failed", 500);
  }
  if (!lookup) {
    return jsonError("not_found", "media not found", 404);
  }
  const libraryToken = verdict.sessionId === MEDIA_LIBRARY_TOKEN_SCOPE;
  let allowed = libraryToken ? isMediaLibraryAvailable(c) : lookup.ownerSessionId === verdict.sessionId;
  if (!allowed && !libraryToken) {
    try {
      allowed = await store.isReferencedBy(id, verdict.sessionId);
    } catch {
      return jsonError("internal", "media reference check failed", 500);
    }
  }
  if (!allowed) {
    return jsonError("forbidden", "session does not reference this media", 403);
  }
  const svgHeaders = normalizeMimeType(lookup.mime) === SVG_MIME ? {
    "content-disposition": "attachment",
    "content-security-policy": "sandbox"
  } : {};
  const etag = `"${id}"`;
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        "cache-control": "private, max-age=300, immutable",
        ...svgHeaders
      }
    });
  }
  const ref = { id, mime: lookup.mime, size: lookup.size };
  const baseHeaders = {
    "content-type": lookup.mime,
    "content-length": String(lookup.size),
    etag,
    "cache-control": "private, max-age=300, immutable",
    // Asset is opaque content; instruct browsers not to sniff alternate types.
    "x-content-type-options": "nosniff",
    // Uploads reject SVG, but rows predating that ban (or written by another
    // media producer) must still never render inline on the app origin.
    ...svgHeaders
  };
  try {
    if (lookup.size > STREAM_THRESHOLD_BYTES && typeof store.openReadStream === "function") {
      const stream = await store.openReadStream(ref);
      return new Response(stream, { status: 200, headers: baseHeaders });
    }
    const bytes = await store.get(ref);
    let body;
    if (bytes instanceof Uint8Array) {
      body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      );
    } else {
      body = await bytes.arrayBuffer();
    }
    return new Response(body, { status: 200, headers: baseHeaders });
  } catch {
    return jsonError("internal", "media read failed", 500);
  }
});
export {
  ABANDONED_MEDIA_PIN_MAX_AGE_MS,
  mediaRoutes
};
