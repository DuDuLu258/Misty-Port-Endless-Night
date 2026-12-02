import { errorBody } from "../../api-error.js";
import {
  PLUGIN_USER_SETTINGS_HEADER_MAX_BUCKETS,
  PLUGIN_USER_SETTINGS_HEADER_MAX_BYTES,
  PLUGIN_USER_SETTINGS_HEADER_MAX_IDENTIFIER_BYTES,
  PLUGIN_USER_SETTINGS_HEADER_MAX_KEYS_PER_BUCKET,
  PLUGIN_USER_SETTINGS_HEADER_TOO_LARGE_CODE,
  utf8ByteLength
} from "@covel/shared/plugin-user-settings-header";
import { decodeBase64Json } from "../../lib/base64-json.js";
async function loadSessionPluginUserSettings(store, session, playerSettings) {
  const world = session.worldId ? await store.getWorld(session.worldId) : null;
  return mergePluginUserSettings(
    readWorldPluginSettings(world?.metadata),
    playerSettings
  );
}
function readPluginUserSettings(c) {
  const decoded = decodePluginUserSettingsHeader(
    c.req.header("X-Plugin-User-Settings")
  );
  if (decoded.ok) return decoded;
  return {
    ok: false,
    response: c.json(
      errorBody(decoded.error, { code: decoded.code }),
      decoded.status
    )
  };
}
function headerLimitError(error) {
  return {
    ok: false,
    status: 431,
    code: PLUGIN_USER_SETTINGS_HEADER_TOO_LARGE_CODE,
    error
  };
}
function decodePluginUserSettingsHeader(raw) {
  if (!raw) return { ok: true, settings: void 0 };
  if (utf8ByteLength(raw) > PLUGIN_USER_SETTINGS_HEADER_MAX_BYTES) {
    return headerLimitError("X-Plugin-User-Settings exceeds 8 KiB");
  }
  const json = decodeBase64Json(raw);
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { ok: true, settings: void 0 };
  }
  const buckets = Object.entries(json);
  if (buckets.length > PLUGIN_USER_SETTINGS_HEADER_MAX_BUCKETS) {
    return headerLimitError(
      "X-Plugin-User-Settings has too many plugin buckets"
    );
  }
  const out = {};
  for (const [pluginId, bucket] of buckets) {
    if (utf8ByteLength(pluginId) > PLUGIN_USER_SETTINGS_HEADER_MAX_IDENTIFIER_BYTES) {
      return headerLimitError("X-Plugin-User-Settings plugin id is too long");
    }
    if (!bucket || typeof bucket !== "object" || Array.isArray(bucket))
      continue;
    const entries = Object.entries(bucket);
    if (entries.length > PLUGIN_USER_SETTINGS_HEADER_MAX_KEYS_PER_BUCKET) {
      return headerLimitError(
        "X-Plugin-User-Settings bucket has too many keys"
      );
    }
    for (const [settingKey] of entries) {
      if (utf8ByteLength(settingKey) > PLUGIN_USER_SETTINGS_HEADER_MAX_IDENTIFIER_BYTES) {
        return headerLimitError(
          "X-Plugin-User-Settings setting key is too long"
        );
      }
    }
    out[pluginId] = Object.fromEntries(entries);
  }
  return {
    ok: true,
    settings: Object.keys(out).length > 0 ? out : void 0
  };
}
function readWorldPluginSettings(metadata) {
  const raw = metadata?.pluginSettings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const out = {};
  for (const [pluginId, bucket] of Object.entries(
    raw
  )) {
    if (!bucket || typeof bucket !== "object" || Array.isArray(bucket))
      continue;
    out[pluginId] = { ...bucket };
  }
  return Object.keys(out).length > 0 ? out : void 0;
}
function mergePluginUserSettings(worldDefaults, playerOverrides) {
  if (!worldDefaults && !playerOverrides) return void 0;
  const pluginIds = /* @__PURE__ */ new Set([
    ...Object.keys(worldDefaults ?? {}),
    ...Object.keys(playerOverrides ?? {})
  ]);
  const out = {};
  for (const pluginId of pluginIds) {
    out[pluginId] = {
      ...worldDefaults?.[pluginId],
      ...playerOverrides?.[pluginId]
    };
  }
  return Object.keys(out).length > 0 ? out : void 0;
}
export {
  decodePluginUserSettingsHeader,
  loadSessionPluginUserSettings,
  mergePluginUserSettings,
  readPluginUserSettings,
  readWorldPluginSettings
};
