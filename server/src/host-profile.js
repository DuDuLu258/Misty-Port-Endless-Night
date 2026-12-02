import { createHash, timingSafeEqual } from "node:crypto";
import { readRuntimeEnv } from "@covel/shared";
import { errorBody } from "./api-error.js";
const HOST_ACTIONS = [
  "session.access",
  "session.create",
  "session.list",
  "world.write",
  "world.generate",
  "plugin.community",
  "server.diagnostics",
  "model.probe",
  "model-db.refresh",
  "server.settings",
  "host.config",
  "host.files",
  "media.cleanup",
  "media.library"
];
const OPERATOR_TOKEN_REQUIRED_CODE = "operator_token_required";
function safeEqual(a, b) {
  return timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest()
  );
}
function accessRules(f) {
  const open = { kind: "open" };
  const operatorDenial = (message = "Operator token required on this tier") => ({
    status: 401,
    code: OPERATOR_TOKEN_REQUIRED_CODE,
    message
  });
  const operator = (message) => ({
    kind: "token",
    bearerOnly: false,
    denial: operatorDenial(message)
  });
  const closed = (status, code, message) => ({ kind: "closed", denial: { status, code, message } });
  const desktopToken = {
    kind: "token",
    bearerOnly: true,
    denial: {
      status: 401,
      code: "desktop_rest_token_invalid",
      message: "Desktop REST token missing or invalid"
    }
  };
  const hosted = f.form === "hosted";
  const personal = f.form === "personal";
  const operatorWhenHosted = hosted ? operator() : open;
  const desktopConfig = f.operatorTokenSet ? desktopToken : open;
  return {
    "session.access": personal ? open : {
      kind: "owner",
      denial: {
        status: 401,
        code: "session_owner_required",
        message: "Session owner token missing or invalid"
      }
    },
    "session.create": hosted ? operator("Operator token required to create sessions on this tier") : open,
    // Shared mirrors are listed to nobody: the only callers would be other
    // players. The route answers an empty list. ENABLE_DEBUG_PAGE keeps the
    // listing for the /debug tooling.
    "session.list": f.sharedMirrors && !f.debugRoutes ? closed(403, "session_list_unavailable", "Sessions are not listed") : operatorWhenHosted,
    "world.write": personal ? open : operator("Operator token required to modify shared worlds"),
    "world.generate": operatorWhenHosted,
    "plugin.community": operatorWhenHosted,
    "server.diagnostics": operatorWhenHosted,
    "model.probe": operatorWhenHosted,
    "model-db.refresh": operatorWhenHosted,
    // On a hosted tier these settings are the operator's, set through the
    // environment; a write is refused whatever the caller presents.
    "server.settings": hosted ? closed(
      403,
      "server_settings_operator_only",
      "Server settings are set by the operator of this server"
    ) : desktopConfig,
    "host.config": desktopConfig,
    // A production server without the token writes packages to disk only
    // when the operator opted in (COVEL_INSTALL_API_ENABLED=1).
    "host.files": hosted ? { kind: "token", bearerOnly: true, denial: operatorDenial() } : f.operatorTokenSet ? desktopToken : f.production && !f.installApiEnabled ? closed(
      403,
      "install_api_disabled",
      "Install API is disabled in production"
    ) : open,
    // No admin authentication is wired for commercial; the closed rule makes
    // that explicit to callers.
    "media.cleanup": f.tier === "commercial" ? closed(
      503,
      "unavailable",
      "cleanup endpoint not available in this deployment tier"
    ) : operatorWhenHosted,
    // Only where one player owns everything the MediaStore holds: the other
    // forms share it between owners and keep no per-owner media index.
    "media.library": personal ? open : closed(
      503,
      "unavailable",
      "media library is not available in this deployment"
    )
  };
}
function deriveHostProfile(env, facts) {
  const tier = env.deploymentTier;
  const hosted = tier !== "self";
  const production = env.nodeEnv === "production";
  const sharedMirrors = production && facts.storeBackend === "memory";
  const form = hosted ? "hosted" : sharedMirrors ? "browser-private" : "personal";
  const operatorToken = env.desktopRestToken;
  return {
    tier,
    form,
    access: accessRules({
      tier,
      form,
      sharedMirrors,
      production,
      operatorTokenSet: operatorToken !== void 0,
      debugRoutes: env.debugRoutes,
      installApiEnabled: env.installApiEnabled
    }),
    isOperatorToken: (token) => operatorToken !== void 0 && safeEqual(token, operatorToken),
    network: { checkHost: !hosted, allowedHosts: env.allowedHosts },
    credentials: {
      capabilityOverrides: hosted ? "restrict-only" : "full",
      provider: { localNetwork: !hosted, sessionlessCommunityWires: !hosted }
    },
    retention: {
      playerServerSettings: !hosted,
      mediaCleanup: env.mediaCleanupEnabled
    }
  };
}
function hostProfileProblems(env) {
  const tier = env.deploymentTier;
  const hosted = tier !== "self";
  const problems = [];
  if (hosted && !env.mediaTokenSecret?.trim()) {
    problems.push(
      "COVEL_MEDIA_TOKEN_SECRET must be set (signed media URLs need a stable secret on shared hosts)"
    );
  }
  if (hosted && !env.desktopRestToken?.trim()) {
    problems.push(
      `authentication is not configured \u2014 DEPLOYMENT_TIER=${tier} requires the operator token for session creation and admin surfaces (set COVEL_DESKTOP_REST_TOKEN or deploy behind an authenticating layer)`
    );
  }
  if (tier === "commercial" && env.corsOrigins.length === 0) {
    problems.push(
      "CORS_ORIGIN must list explicit allowed origins (the localhost dev defaults are not a commercial posture)"
    );
  }
  if (hosted && env.allowedHosts.length > 0) {
    problems.push(
      `COVEL_ALLOWED_HOSTS has no effect with DEPLOYMENT_TIER=${tier}: the Host check runs only on the self tier, and a hosted tier authenticates requests instead. Remove it, or use DEPLOYMENT_TIER=self`
    );
  }
  if (tier === "commercial" && env.mediaCleanupEnabled) {
    problems.push(
      "COVEL_MEDIA_CLEANUP_ENABLED cannot be used with DEPLOYMENT_TIER=commercial: the cleanup endpoint stays closed on this tier. Remove it"
    );
  }
  return problems;
}
function resolveHostProfile(env, facts) {
  const problems = hostProfileProblems(env);
  if (problems.length > 0) {
    throw new Error(
      `[host-profile] Refusing to start with DEPLOYMENT_TIER=${env.deploymentTier}:
  - ${problems.join("\n  - ")}`
    );
  }
  return deriveHostProfile(env, facts);
}
function hostProfileMiddleware(profile) {
  return async (c, next) => {
    c.set("hostProfile", profile);
    await next();
  };
}
function hostProfileOf(c) {
  const resolved = c.get("hostProfile");
  if (resolved) return resolved;
  const env = readRuntimeEnv();
  return deriveHostProfile(env, {
    storeBackend: c.get("storeBackend") ?? env.storeBackend
  });
}
function bearerToken(c) {
  const header = (c.req.header("authorization") ?? "").trim();
  return /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() || void 0;
}
function presentedToken(c) {
  const bearer = bearerToken(c);
  if (bearer) return bearer;
  const header = c.req.header("x-session-token")?.trim();
  if (header) return header;
  return c.req.query("session_token")?.trim() || void 0;
}
function denialFor(c, action) {
  const profile = hostProfileOf(c);
  const rule = profile.access[action];
  switch (rule.kind) {
    case "open":
      return null;
    case "token": {
      const token = rule.bearerOnly ? bearerToken(c) : presentedToken(c);
      return token !== void 0 && profile.isOperatorToken(token) ? null : rule.denial;
    }
    case "owner":
      throw new Error(`Host action ${action} needs a session to decide`);
    case "closed":
      return rule.denial;
  }
}
function allowsAccess(c, action) {
  return denialFor(c, action) === null;
}
function requireAccess(c, action) {
  const denial = denialFor(c, action);
  return denial ? c.json(errorBody(denial.message, { code: denial.code }), denial.status) : void 0;
}
function accessGuard(action) {
  return async (c, next) => {
    const denied = requireAccess(c, action);
    if (denied) return denied;
    await next();
  };
}
const LOOPBACK_BINDS = /* @__PURE__ */ new Set(["127.0.0.1", "::1", "localhost"]);
function bindWarnings(profile, bindHost) {
  if (LOOPBACK_BINDS.has(bindHost)) return [];
  const warnings = [];
  if (profile.access["session.access"].kind === "open") {
    warnings.push(
      `[security] Listening on ${bindHost} with DEPLOYMENT_TIER=${profile.tier}: session and plugin APIs are UNAUTHENTICATED. Anyone who can reach this port can control sessions and spend configured provider keys. Keep COVEL_BIND_HOST=127.0.0.1, or set DEPLOYMENT_TIER=demo|commercial with COVEL_DESKTOP_REST_TOKEN to enforce owner tokens.`
    );
  }
  if (profile.network.checkHost && profile.network.allowedHosts.length === 0) {
    warnings.push(
      `[security] Listening on ${bindHost}, but requests are answered only when their Host is localhost, 127.0.0.1 or [::1]. List any other name this server is opened by in COVEL_ALLOWED_HOSTS.`
    );
  }
  return warnings;
}
export {
  HOST_ACTIONS,
  accessGuard,
  allowsAccess,
  bindWarnings,
  deriveHostProfile,
  hostProfileMiddleware,
  hostProfileOf,
  presentedToken,
  requireAccess,
  resolveHostProfile,
  safeEqual
};
