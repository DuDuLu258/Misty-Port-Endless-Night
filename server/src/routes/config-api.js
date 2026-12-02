import { Hono } from "hono";
import { z } from "zod";
import { resolve, join, dirname, isAbsolute } from "node:path";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  renameSync,
  unlinkSync
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, platform } from "node:os";
import { spawn } from "node:child_process";
import {
  patchDesktopConfigFile,
  readDesktopConfigFile
} from "@covel/shared/desktop-config/node";
import {
  parseProviderKeysEnv,
  providerApiKeysFromEnv,
  providerKeyToId,
  readRuntimeEnv,
  toApiKeyEnvMap
} from "@covel/shared";
import {
  emptySettingsPersistenceBundle,
  nextSettingsPersistenceBundle,
  parseSettingsPersistenceBundle
} from "@covel/shared/settings-persistence";
import { errorBody, listBody, readJsonBody } from "../api-error.js";
import { LLM_TOML_STARTER } from "../ai-setup.js";
import {
  configureOutboundProxy,
  getOutboundProxyStatus,
  normalizeOutboundProxyConfig,
  prepareOutboundProxy
} from "@covel/ai-provider";
import {
  readStoredProxyConfig,
  writeStoredProxyConfig
} from "../lib/proxy-config.js";
import { getDesktopSystemProxyResolver } from "../lib/desktop-system-proxy.js";
import { captureBootKeySources } from "../lib/env-key-overrides.js";
import { accessGuard, allowsAccess, hostProfileOf } from "../host-profile.js";
function createConfigApiRoutes(deps) {
  const app = new Hono();
  const requireToken = accessGuard("host.config");
  const initialCovelHome = resolveCovelHome();
  const externalApiKeys = {
    ...deps.externalApiKeys ?? providerApiKeysFromEnv()
  };
  captureBootKeySources(externalApiKeys);
  const systemProxyUrl = readRuntimeEnv().systemProxyUrl;
  const resolveSystemProxy = getDesktopSystemProxyResolver();
  try {
    configureOutboundProxy({
      ...initialCovelHome ? readStoredProxyConfig(initialCovelHome) : { mode: "direct" },
      systemProxyUrl,
      resolveSystemProxy
    });
  } catch (error) {
    console.warn(
      "[proxy-config] Ignoring invalid stored proxy settings:",
      error
    );
    configureOutboundProxy({
      mode: "direct",
      systemProxyUrl,
      resolveSystemProxy
    });
  }
  app.get("/api/config/info", (c) => {
    if (!allowsAccess(c, "server.diagnostics")) {
      return c.json({
        isDesktop: false,
        requiresAuth: true,
        covelHome: null,
        dataRoot: null,
        dbPath: null,
        logsDir: null,
        llmTomlPath: null,
        keysEnvPath: null,
        pluginsDir: null,
        worldsDir: null
      });
    }
    const covelHome = resolveCovelHome();
    const env = readRuntimeEnv();
    const inDesktopMode = covelHome !== null;
    return c.json({
      isDesktop: inDesktopMode,
      covelHome,
      dataRoot: resolveDataRoot(),
      dbPath: env.sqlitePath ?? null,
      logsDir: env.logsDir ?? null,
      llmTomlPath: env.llmToml ?? null,
      keysEnvPath: covelHome ? join(covelHome, "keys.env") : null,
      pluginsDir: env.userPluginsDir ?? null,
      worldsDir: env.userWorldsDir ?? null,
      // True when the desktop shell injected a per-launch bearer token. The
      // renderer must attach `Authorization: Bearer <token>` on privileged
      // config calls (settings read/write, key reads/writes, data-root writes,
      // open-folder).
      requiresAuth: hostProfileOf(c).access["host.config"].kind !== "open"
    });
  });
  app.get("/api/config/keys", requireToken, (c) => {
    const covelHome = resolveCovelHome();
    if (!covelHome) return c.json(listBody([]));
    const file = join(covelHome, "keys.env");
    let entries;
    try {
      entries = readKeysEnv(file);
    } catch {
      return c.json(
        errorBody("keys.env could not be read safely", {
          code: "keys_file_unreadable"
        }),
        500
      );
    }
    const providers = [];
    for (const key of Object.keys(entries)) {
      if (entries[key]) {
        providers.push(key);
      }
    }
    return c.json(listBody(providers));
  });
  app.put("/api/config/keys", requireToken, async (c) => {
    const covelHome = resolveCovelHome();
    if (!covelHome) {
      return c.json(
        errorBody("Key persistence is not available on this deployment.", {
          code: "key_persistence_unavailable"
        }),
        400
      );
    }
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const validated = z.record(
      z.string(),
      z.string().trim().refine((value) => !/[\r\n]/.test(value)).nullable()
    ).safeParse(parsed.body);
    if (!validated.success) {
      return c.json(
        errorBody("Keys must be single-line strings or null", {
          code: "invalid_provider_keys_body"
        }),
        400
      );
    }
    const file = join(covelHome, "keys.env");
    let entries;
    try {
      entries = readKeysEnv(file);
    } catch {
      return c.json(
        errorBody(
          "Refusing to overwrite an unreadable keys.env; repair or back it up first",
          { code: "keys_file_unreadable" }
        ),
        409
      );
    }
    const updates = /* @__PURE__ */ new Map();
    for (const [provider, raw] of Object.entries(validated.data)) {
      const providerId = providerKeyToId(provider);
      if (!providerId) continue;
      if (typeof raw === "string" && raw.trim()) {
        entries[providerId] = raw.trim();
        updates.set(providerId, raw.trim());
      } else {
        delete entries[providerId];
        updates.set(providerId, null);
      }
    }
    writeKeysEnv(file, entries);
    for (const [providerId, value] of updates) {
      const externalKey = externalApiKeys[providerId];
      if (externalKey !== void 0) deps.apiKeys[providerId] = externalKey;
      else if (value === null) delete deps.apiKeys[providerId];
      else deps.apiKeys[providerId] = value;
    }
    return c.json({ ok: true });
  });
  app.get("/api/config/settings", requireToken, (c) => {
    const covelHome = resolveCovelHome();
    if (!covelHome) {
      return c.json(emptySettingsPersistenceBundle());
    }
    const file = join(covelHome, "settings.json");
    if (!existsSync(file)) {
      return c.json(emptySettingsPersistenceBundle());
    }
    try {
      return c.json(readSettingsBundle(file));
    } catch {
      return c.json(
        errorBody("settings.json could not be read safely", {
          code: "settings_file_invalid"
        }),
        500
      );
    }
  });
  app.put("/api/config/settings", requireToken, async (c) => {
    const covelHome = resolveCovelHome();
    if (!covelHome) {
      return c.json(
        errorBody("Not a desktop deployment", {
          code: "not_desktop_deployment"
        }),
        400
      );
    }
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const body = parsed.body;
    if (!body || typeof body !== "object") {
      return c.json(
        errorBody("Body must be { entries: object }", {
          code: "invalid_settings_body"
        }),
        400
      );
    }
    const rawEntries = body.entries;
    if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
      return c.json(
        errorBody("Body must be { entries: object }", {
          code: "invalid_settings_body"
        }),
        400
      );
    }
    const entries = rawEntries;
    const rawExpectedRevision = body.expectedRevision;
    if (typeof rawExpectedRevision !== "number" || !Number.isInteger(rawExpectedRevision) || rawExpectedRevision < 0) {
      return c.json(
        errorBody("Body must include expectedRevision: non-negative integer", {
          code: "invalid_settings_body"
        }),
        400
      );
    }
    const expectedRevision = rawExpectedRevision;
    const file = join(covelHome, "settings.json");
    let current;
    try {
      current = existsSync(file) ? readSettingsBundle(file) : emptySettingsPersistenceBundle();
    } catch {
      return c.json(
        errorBody(
          "Refusing to overwrite an unreadable settings.json; repair or back it up first",
          { code: "settings_file_invalid" }
        ),
        409
      );
    }
    if (current.revision !== expectedRevision) {
      return c.json(
        errorBody("settings.json changed in another instance", {
          code: "settings_revision_conflict",
          details: { revision: current.revision }
        }),
        409
      );
    }
    const payload = nextSettingsPersistenceBundle(entries, current.revision);
    writePrivateFileAtomic(file, JSON.stringify(payload, null, 2) + "\n");
    return c.json(payload);
  });
  app.get("/api/config/proxy", requireToken, (c) => {
    if (!resolveCovelHome()) {
      return c.json(
        errorBody("Proxy configuration is available only in desktop mode.", {
          code: "proxy_config_unavailable"
        }),
        400
      );
    }
    return c.json(getOutboundProxyStatus());
  });
  app.put("/api/config/proxy", requireToken, async (c) => {
    const covelHome = resolveCovelHome();
    if (!covelHome) {
      return c.json(
        errorBody("Proxy configuration is available only in desktop mode.", {
          code: "proxy_config_unavailable"
        }),
        400
      );
    }
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const body = parsed.body;
    if (!body || typeof body !== "object") {
      return c.json(
        errorBody("Body must be { mode, url? }", {
          code: "invalid_proxy_config"
        }),
        400
      );
    }
    let config;
    try {
      const rawMode = body.mode;
      if (typeof rawMode !== "string") {
        throw new Error("Proxy mode is required.");
      }
      config = normalizeOutboundProxyConfig({
        mode: rawMode,
        url: body.url
      });
    } catch (error) {
      return c.json(
        errorBody(error instanceof Error ? error.message : String(error), {
          code: "invalid_proxy_config"
        }),
        400
      );
    }
    readDesktopConfigFile(join(covelHome, "config.toml"));
    let prepared;
    try {
      prepared = prepareOutboundProxy({
        ...config,
        systemProxyUrl: readRuntimeEnv().systemProxyUrl,
        resolveSystemProxy
      });
    } catch (error) {
      return c.json(
        errorBody(error instanceof Error ? error.message : String(error), {
          code: "invalid_proxy_config"
        }),
        400
      );
    }
    try {
      writeStoredProxyConfig(covelHome, config);
    } catch (error) {
      prepared.dispose();
      throw error;
    }
    return c.json(prepared.commit());
  });
  app.put("/api/config/data-root", requireToken, async (c) => {
    const covelHome = resolveCovelHome();
    if (!covelHome) {
      return c.json(
        errorBody("Not a desktop deployment", {
          code: "not_desktop_deployment"
        }),
        400
      );
    }
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const body = parsed.body;
    const newPath = body && typeof body === "object" ? body.path : void 0;
    if (!newPath || typeof newPath !== "string" || !newPath.trim()) {
      return c.json(
        errorBody("Body must include { path: string }", {
          code: "invalid_data_root_body"
        }),
        400
      );
    }
    const trimmed = newPath.trim();
    if (!isAbsolute(trimmed)) {
      return c.json(
        errorBody("data_root must be an absolute path", {
          code: "data_root_not_absolute"
        }),
        400
      );
    }
    writeDataRootInConfig(covelHome, trimmed);
    return c.json({ ok: true, restartRequired: true });
  });
  app.post("/api/config/open-folder", requireToken, async (c) => {
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    const body = parsed.body;
    const target = body && typeof body === "object" ? body.target : void 0;
    const covelHome = resolveCovelHome();
    const env = readRuntimeEnv();
    const targetMap = {
      config: covelHome,
      data: resolveDataRoot(),
      logs: env.logsDir,
      "llm.toml": env.llmToml ? resolve(env.llmToml) : covelHome ? join(covelHome, "llm.toml") : null,
      "keys.env": covelHome ? join(covelHome, "keys.env") : null
    };
    if (!target || !Object.hasOwn(targetMap, target)) {
      return c.json(
        errorBody(
          `target must be one of: ${Object.keys(targetMap).join(", ")}`,
          { code: "invalid_open_target" }
        ),
        400
      );
    }
    const path = targetMap[target];
    let created = false;
    if (target === "llm.toml" && covelHome && path && !existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, LLM_TOML_STARTER, { flag: "wx" });
      created = true;
    }
    if (!path || !existsSync(path)) {
      return c.json(
        errorBody(`"${target}" is not available at ${path}`, {
          code: "open_target_unavailable"
        }),
        400
      );
    }
    await openInFileManager(path);
    return c.json({ ok: true, created });
  });
  return app;
}
function openInFileManager(folder) {
  const cmd = platform() === "win32" ? "explorer" : platform() === "darwin" ? "open" : "xdg-open";
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, [folder], {
      detached: true,
      stdio: "ignore"
    });
    child.on("error", reject);
    child.on("spawn", () => {
      child.unref();
      resolvePromise();
    });
  });
}
function writeDataRootInConfig(covelHome, newPath) {
  patchDesktopConfigFile(join(covelHome, "config.toml"), {
    paths: { data_root: newPath }
  });
}
function resolveDataRoot() {
  const env = readRuntimeEnv();
  if (env.dataRoot) return env.dataRoot;
  if (env.userWorldsDir) {
    return resolve(env.userWorldsDir, "..");
  }
  return null;
}
function resolveCovelHome() {
  const env = readRuntimeEnv();
  if (!env.desktopRest) return null;
  if (env.covelHome) return env.covelHome;
  const candidate = join(homedir(), ".covel");
  return existsSync(candidate) ? candidate : null;
}
function readKeysEnv(file) {
  if (!existsSync(file)) return {};
  return parseProviderKeysEnv(readFileSync(file, "utf-8")).keys;
}
function readSettingsBundle(file) {
  return parseSettingsPersistenceBundle(
    JSON.parse(readFileSync(file, "utf-8"))
  );
}
function writePrivateFileAtomic(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, contents, { mode: 384 });
    chmodSync(temp, 384);
    renameSync(temp, file);
  } catch (err) {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
    }
    throw err;
  }
}
function writeKeysEnv(file, entries) {
  const envEntries = toApiKeyEnvMap(entries);
  const unrecognized = existsSync(file) ? parseProviderKeysEnv(readFileSync(file, "utf-8")).unrecognizedLines : [];
  const header = `# Covel provider API keys. One KEY=VALUE per line.
# Managed by Settings \u2192 Desktop. Manual edits survive restarts.
# File mode is 0600 \u2014 keep it that way.

`;
  const body = Object.entries(envEntries).map(([k, v]) => `${k}=${v.trim()}`).join("\n");
  writePrivateFileAtomic(
    file,
    header + body + "\n" + unrecognized.map((line) => `${line}
`).join("")
  );
}
export {
  createConfigApiRoutes,
  resolveCovelHome
};
