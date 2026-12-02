import { getConnInfo } from "@hono/node-server/conninfo";
import { readRuntimeEnv } from "@covel/shared";
import { errorBody } from "../api-error.js";
const WINDOW_MS = 6e4;
const DEFAULT_MAX_ENTRIES = 1e4;
const TEMPLATE_BUDGET_FACTOR = 8;
function parseTrustedProxyIps(raw) {
  return new Set(
    (raw ?? "").split(",").map((part) => part.trim()).filter(Boolean)
  );
}
function normalizeIp(value) {
  if (!value) return void 0;
  const trimmed = value.trim();
  if (!trimmed) return void 0;
  if (trimmed.startsWith("::ffff:")) return trimmed.slice("::ffff:".length);
  return trimmed;
}
function requestRemoteAddr(c) {
  try {
    return normalizeIp(getConnInfo(c).remote.address);
  } catch {
    return void 0;
  }
}
function clientIp(c) {
  const env = readRuntimeEnv();
  const remote = requestRemoteAddr(c);
  const trustedProxyIps = parseTrustedProxyIps(env.trustedProxyIps);
  const canTrustForwarded = !!remote && trustedProxyIps.has(remote);
  if (canTrustForwarded) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",")[0];
    return normalizeIp(forwarded) ?? normalizeIp(c.req.header("x-real-ip")) ?? remote ?? "unknown";
  }
  return remote ?? "unknown";
}
function rateLimiter({
  max,
  maxEntries = DEFAULT_MAX_ENTRIES
}) {
  const windows = /* @__PURE__ */ new Map();
  const CLEANUP_INTERVAL = 5 * 6e4;
  let lastCleanup = Date.now();
  return async (c, next) => {
    const now = Date.now();
    if (now - lastCleanup > CLEANUP_INTERVAL) {
      lastCleanup = now;
      for (const [key, entry] of windows) {
        if (now >= entry.resetAt) windows.delete(key);
      }
    }
    const ip = clientIp(c);
    const keys = [
      [`${ip} ${c.req.path}`, max],
      [`${ip} *${c.req.routePath}`, max * TEMPLATE_BUDGET_FACTOR]
    ];
    for (const [key, limit] of keys) {
      const entry = windows.get(key);
      if (entry && now < entry.resetAt && entry.count >= limit) {
        c.header(
          "Retry-After",
          String(Math.ceil((entry.resetAt - now) / 1e3))
        );
        return c.json(
          errorBody("Too many requests", { code: "rate_limit_exceeded" }),
          429
        );
      }
    }
    for (const [key] of keys) {
      const entry = windows.get(key);
      if (entry && now < entry.resetAt) {
        entry.count++;
        continue;
      }
      windows.delete(key);
      for (const [k, e] of windows) {
        if (now < e.resetAt && windows.size < maxEntries) break;
        windows.delete(k);
      }
      windows.set(key, { count: 1, resetAt: now + WINDOW_MS });
    }
    await next();
  };
}
const flightHolds = /* @__PURE__ */ new WeakMap();
function singleFlight(keyOf = (c) => c.req.path) {
  const inflight = /* @__PURE__ */ new Set();
  return async (c, next) => {
    const key = keyOf(c);
    if (inflight.has(key)) {
      return c.json(
        errorBody("Operation already in progress", {
          code: "operation_in_progress"
        }),
        429
      );
    }
    inflight.add(key);
    let holds = 1;
    const release = () => {
      if (--holds === 0) inflight.delete(key);
    };
    flightHolds.set(c, () => {
      if (holds === 0) return () => {
      };
      holds++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release();
      };
    });
    try {
      await next();
    } finally {
      release();
    }
  };
}
function holdSingleFlight(c) {
  return flightHolds.get(c)?.() ?? (() => {
  });
}
export {
  holdSingleFlight,
  rateLimiter,
  singleFlight
};
