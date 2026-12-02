import { resolve, join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { secureHeaders } from "hono/secure-headers";
import { serveStatic } from "@hono/node-server/serve-static";
import { createAiStack } from "./ai-setup.js";
import {
  createMediaStoreFromEnv,
  createStoreFromEnv,
  resolveBackendFromEnv
} from "@covel/store/factory";
import { resolveUserResourceDirs } from "./lib/user-resource-dirs.js";
import {
  createEmbeddingLockHelper,
  createMemoryEmbed,
  createMemoryIndexControl
} from "./embedding-lock.js";
import {
  createGatewayAdapter,
  createPluginRuntimeGateway
} from "@covel/runtime";
import {
  configureProviderHostPolicy,
  fetchWithRetry,
  validateBaseUrlForPlugin
} from "@covel/ai-provider";
import { setTranslationsDirectory } from "@covel/plugin-loader";
import { bootstrapApi } from "./routes/api/bootstrap.js";
import { hasServerRuntimeJobCredentials } from "./runtime-job-readiness.js";
import {
  createInProcessSessionLock
} from "./lib/session-lock.js";
import { createPgAdvisorySessionLock } from "./lib/pg-session-lock.js";
import { applyPendingPackageUpdates } from "./routes/api/install/package-updates.js";
import { cleanupPackageStaging } from "./routes/api/install/package-staging.js";
import { recoverWorldPackageDeletions } from "./routes/api/worlds/file-package.js";
import { isWorldDeleting } from "./world-lifecycle.js";
import { seedAndReconcileWorlds } from "./world-seed-reconcile.js";
import { createWorldFileWatcher } from "./world-file-watcher.js";
import { mountApiRoutes } from "./host-routes.js";
import { createPerRequestLlmMiddleware } from "./middleware/per-request-llm.js";
import { createRequestBodyLimitMiddleware } from "./middleware/request-body-limit.js";
import { createOriginGuardMiddleware } from "./middleware/origin-guard.js";
import { createHostGuardMiddleware } from "./middleware/host-guard.js";
import { pluginFrameHeaders } from "./middleware/plugin-frame-headers.js";
import {
  errorBody,
  makeErrorHandler,
  redactSensitiveQueryParamsInText
} from "./api-error.js";
import { hostProfileMiddleware, resolveHostProfile } from "./host-profile.js";
import {
  providerApiKeysFromEnv,
  parseProviderKeysEnv,
  toApiKeyEnvMap,
  readEnvInt,
  readRuntimeEnv
} from "@covel/shared";
import {
  createServerResourceDrain
} from "./server-resources.js";
import { createApplicationWork } from "./application-work.js";
function loadKeysEnvInto(target) {
  const home = readRuntimeEnv(target).covelHome ?? join(homedir(), ".covel");
  const file = join(home, "keys.env");
  if (!existsSync(file)) return;
  try {
    const { keys } = parseProviderKeysEnv(readFileSync(file, "utf-8"));
    for (const [key, value] of Object.entries(toApiKeyEnvMap(keys))) {
      if (target[key] === void 0) target[key] = value;
    }
  } catch (err) {
    console.warn(`[server] Could not read ${file}:`, err);
  }
}
function mergeDirs(base, user) {
  return user && user !== base ? [base, user] : [base];
}
const app = new Hono();
const env = readRuntimeEnv();
const hostProfile = resolveHostProfile(env, {
  storeBackend: resolveBackendFromEnv()
});
configureProviderHostPolicy(hostProfile.credentials.provider);
const applicationWork = createApplicationWork();
app.use("*", hostProfileMiddleware(hostProfile));
app.use("*", applicationWork.middleware);
const isDev = env.nodeEnv !== "production";
app.onError(makeErrorHandler("[server] Unhandled error", isDev));
const QUIET_LOG_PATHS = new Set(
  (process.env.COVEL_LOG_QUIET_PATHS ?? "/api/health").split(",").map((p) => p.trim()).filter((p) => p.length > 0)
);
const honoLogger = logger(
  (message) => console.log(redactSensitiveQueryParamsInText(message))
);
app.use("*", async (c, next) => {
  if (QUIET_LOG_PATHS.has(c.req.path)) return next();
  return honoLogger(c, next);
});
app.use("*", secureHeaders());
app.use("*", createHostGuardMiddleware(hostProfile.network));
app.use("*", createRequestBodyLimitMiddleware());
const allowDebugRoutes = isDev || env.debugRoutes;
if (!allowDebugRoutes) {
  app.all("/api/debug/*", (c) => c.json(errorBody("Not available"), 403));
  app.all("/api/internal/*", (c) => c.json(errorBody("Not available"), 403));
}
const defaultAllowedOrigins = [
  "http://localhost:5173",
  "http://127.0.0.1:5173"
];
const sidecarOrigins = [
  `http://localhost:${env.serverPort}`,
  `http://127.0.0.1:${env.serverPort}`
];
const isAllowedOrigin = (origin) => {
  const configured = env.corsOrigins.length > 0 ? env.corsOrigins : defaultAllowedOrigins;
  return configured.includes(origin) || sidecarOrigins.includes(origin);
};
app.use(
  "*",
  cors({
    origin: (origin) => {
      if (!origin) return origin;
      return isAllowedOrigin(origin) ? origin : null;
    },
    allowMethods: ["GET", "POST", "PUT", "DELETE", "PATCH"]
  })
);
app.use("*", createOriginGuardMiddleware(isAllowedOrigin));
const externalApiKeys = providerApiKeysFromEnv(process.env);
loadKeysEnvInto(process.env);
const resources = { applicationWork, worldWatchers: [] };
const drainServerResources = createServerResourceDrain(resources);
async function initializeServer() {
  try {
    const ai = createAiStack();
    const storeBackend = resolveBackendFromEnv();
    const store = resources.store = await createStoreFromEnv();
    const mediaStore = resources.mediaStore = await createMediaStoreFromEnv(
      process.env
    );
    let sessionLock;
    let memoryIngestLock;
    let lockSql;
    let ingestLockSql;
    if (storeBackend === "pg" && env.databaseUrl) {
      const { default: postgres } = await import("postgres");
      lockSql = resources.lockSql = postgres(env.databaseUrl, {
        max: readEnvInt("COVEL_PG_LOCK_POOL_MAX", 16)
      });
      sessionLock = createPgAdvisorySessionLock(lockSql);
      ingestLockSql = resources.ingestLockSql = postgres(env.databaseUrl, {
        max: readEnvInt("COVEL_PG_INGEST_LOCK_POOL_MAX", 4)
      });
      memoryIngestLock = createPgAdvisorySessionLock(ingestLockSql);
      console.log(
        "[server] session lock: pg-advisory (cross-pod mutual exclusion enabled)"
      );
    } else {
      sessionLock = createInProcessSessionLock();
      memoryIngestLock = createInProcessSessionLock();
      console.log(
        `[server] session lock: in-process (${storeBackend} backend \u2014 single-process scope)`
      );
    }
    const apiKeys = providerApiKeysFromEnv(process.env);
    const llmAdapter = createGatewayAdapter(ai.gateway, {
      envApiKeys: apiKeys
    });
    const pluginGateway = createPluginRuntimeGateway(ai.gateway, {
      envApiKeys: apiKeys
    });
    const pluginUtils = {
      validateBaseUrl: validateBaseUrlForPlugin,
      fetchWithRetry
    };
    const bundledPluginsDir = env.pluginsDir ?? resolve(import.meta.dirname, "../../../plugins");
    const userDirs = resolveUserResourceDirs(env);
    await cleanupPackageStaging(userDirs.plugins);
    await cleanupPackageStaging(userDirs.worlds);
    await recoverWorldPackageDeletions(store, userDirs.worlds);
    const pluginsDirs = mergeDirs(bundledPluginsDir, userDirs.plugins);
    setTranslationsDirectory(userDirs.translations);
    const ensureEmbeddingLock = createEmbeddingLockHelper({
      store,
      ai,
      apiKeys
    });
    const memoryEmbed = createMemoryEmbed({ ai, apiKeys });
    const memoryIndex = createMemoryIndexControl({ store, ai, apiKeys });
    const perRequestLlm = createPerRequestLlmMiddleware({
      ai,
      envApiKeys: apiKeys,
      defaultLlmAdapter: llmAdapter,
      defaultPluginGateway: pluginGateway
    });
    const bundledWorldsDir = env.worldsDir ?? resolve(import.meta.dirname, "../../../worlds");
    const worldsDirs = mergeDirs(bundledWorldsDir, userDirs.worlds);
    const api = resources.api = await bootstrapApi({
      applicationWork,
      pluginsDir: bundledPluginsDir,
      pluginsDirs,
      worldsDirs,
      covelHome: env.covelHome,
      llmAdapter,
      canRunRuntimeJobWithServerServices: ({ model }) => hasServerRuntimeJobCredentials(ai.gateway, model, apiKeys),
      pluginGateway,
      pluginUtils,
      store,
      storeBackend,
      hostProfile,
      mediaStore,
      mediaBackend: env.mediaBackend,
      vectorBackend: env.vectorBackend,
      ensureEmbeddingLock,
      memoryIndex,
      memoryEmbed,
      perRequestMiddleware: [perRequestLlm],
      sessionLock,
      memoryIngestLock
    });
    await applyPendingPackageUpdates(userDirs.worlds, async (id) => {
      const world = await store.getWorld(id);
      if (world && (world.metadata?.packageModified || isWorldDeleting(world)))
        throw new Error(
          "World was edited or is being deleted; queued update was not applied"
        );
    });
    await seedAndReconcileWorlds(store, worldsDirs, sessionLock);
    for (const dir of worldsDirs) {
      const watcher = createWorldFileWatcher(
        dir,
        store,
        api.eventBus,
        sessionLock,
        worldsDirs
      );
      resources.worldWatchers.push(watcher);
      watcher.start();
    }
    mountApiRoutes(app, { api, ai, store, apiKeys, externalApiKeys });
    if (env.serveStatic) {
      const root = env.staticDir;
      app.use("/*", pluginFrameHeaders());
      app.use("/*", serveStatic({ root }));
      app.get("*", serveStatic({ root, path: "/index.html" }));
    }
  } catch (error) {
    await drainServerResources();
    throw error;
  }
}
await initializeServer();
export {
  app,
  drainServerResources,
  hostProfile
};
