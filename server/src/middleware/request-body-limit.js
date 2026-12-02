import { bodyLimit } from "hono/body-limit";
import { BROWSER_CHECKPOINT_MAX_BYTES } from "@covel/store/browser-sync";
import { errorBody } from "../api-error.js";
const DEFAULT_BODY_LIMIT_BYTES = 1 * 1024 * 1024;
const INSTALL_BODY_LIMIT_BYTES = 20 * 1024 * 1024;
const BROWSER_CHECKPOINT_BODY_LIMIT_BYTES = BROWSER_CHECKPOINT_MAX_BYTES;
const onBodyTooLarge = (c) => c.json(errorBody("Payload Too Large"), 413);
const defaultBodyLimit = bodyLimit({
  maxSize: DEFAULT_BODY_LIMIT_BYTES,
  onError: onBodyTooLarge
});
const installBodyLimit = bodyLimit({
  maxSize: INSTALL_BODY_LIMIT_BYTES,
  onError: onBodyTooLarge
});
const browserCheckpointBodyLimit = bodyLimit({
  maxSize: BROWSER_CHECKPOINT_BODY_LIMIT_BYTES,
  onError: onBodyTooLarge
});
function createRequestBodyLimitMiddleware() {
  return (c, next) => {
    if (c.req.method === "PUT" && /^\/api\/sessions\/[^/]+\/browser-checkpoint$/.test(c.req.path)) {
      return browserCheckpointBodyLimit(c, next);
    }
    if (c.req.path === "/api/install" || c.req.path.startsWith("/api/install/") || // Player image uploads (POST /api/media) — content-addressed portraits
    // are a few MB. GET /api/media/:id has no body, so the wider cap there
    // is harmless.
    c.req.path === "/api/media") {
      return installBodyLimit(c, next);
    }
    return defaultBodyLimit(c, next);
  };
}
export {
  BROWSER_CHECKPOINT_BODY_LIMIT_BYTES,
  DEFAULT_BODY_LIMIT_BYTES,
  INSTALL_BODY_LIMIT_BYTES,
  createRequestBodyLimitMiddleware
};
