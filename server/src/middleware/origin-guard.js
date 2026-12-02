import { errorBody } from "../api-error.js";
const WRITE_METHODS = /* @__PURE__ */ new Set(["POST", "PUT", "PATCH", "DELETE"]);
function hostOf(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return void 0;
  }
}
function createOriginGuardMiddleware(isAllowedOrigin) {
  return async (c, next) => {
    if (!WRITE_METHODS.has(c.req.method)) return next();
    const origin = c.req.header("origin");
    if (origin === void 0 || isAllowedOrigin(origin)) return next();
    const originHost = hostOf(origin);
    const sameHost = originHost !== void 0 && (originHost === hostOf(c.req.url) || originHost === c.req.header("x-forwarded-host"));
    if (sameHost) return next();
    return c.json(
      errorBody("Cross-origin request refused", {
        code: "origin_not_allowed"
      }),
      403
    );
  };
}
export {
  createOriginGuardMiddleware
};
