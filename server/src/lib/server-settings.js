import {
  SERVER_SETTINGS,
  describeServerSetting,
  serverSettingDefinition
} from "@covel/shared";
const REFRESH_AFTER_MS = 3e4;
class ServerSettingsValidationError extends Error {
  constructor(code, message, key) {
    super(message);
    this.code = code;
    this.key = key;
    this.name = "ServerSettingsValidationError";
  }
  code;
  key;
}
function createServerSettings(store, { playerWritable, now = Date.now }) {
  let cache = /* @__PURE__ */ new Map();
  let loadedAt = Number.NEGATIVE_INFINITY;
  let refreshing = null;
  async function load() {
    const records = await store.listServerSettings();
    cache = new Map(records.map((record) => [record.key, record.value]));
    loadedAt = now();
  }
  function refreshWhenStale() {
    if (refreshing || now() - loadedAt < REFRESH_AFTER_MS) return;
    refreshing = load().catch((error) => {
      loadedAt = now();
      console.warn("[server-settings] refresh failed:", error);
    }).finally(() => {
      refreshing = null;
    });
  }
  function info(key) {
    const definition = serverSettingDefinition(key);
    return definition && describeServerSetting(definition, cache.get(key), playerWritable);
  }
  return {
    playerWritable,
    load,
    stored(key) {
      refreshWhenStale();
      return cache.get(key);
    },
    describe() {
      return {
        settings: Object.fromEntries(
          SERVER_SETTINGS.map((definition) => [
            definition.key,
            describeServerSetting(
              definition,
              cache.get(definition.key),
              playerWritable
            )
          ])
        )
      };
    },
    parsePatch(body) {
      const entries = body && typeof body === "object" && !Array.isArray(body) ? body.entries : void 0;
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
        throw new ServerSettingsValidationError(
          "invalid_server_settings_body",
          "Body must be { entries: { [key]: value | null } }"
        );
      }
      const patch = {};
      for (const [key, value] of Object.entries(entries)) {
        const definition = serverSettingDefinition(key);
        if (!definition) {
          throw new ServerSettingsValidationError(
            "unknown_server_setting",
            `"${key}" is not a server setting`,
            key
          );
        }
        if (info(key)?.source === "env") {
          throw new ServerSettingsValidationError(
            "server_setting_fixed",
            `"${key}" is fixed by the environment of this server`,
            key
          );
        }
        if (value === null) {
          patch[key] = null;
          continue;
        }
        const parsed = definition.schema.safeParse(value);
        if (!parsed.success) {
          throw new ServerSettingsValidationError(
            "invalid_server_setting_value",
            `"${key}" does not accept this value`,
            key
          );
        }
        patch[key] = parsed.data;
      }
      return patch;
    },
    async write(patch) {
      const updatedAt = new Date(now()).toISOString();
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) await store.deleteServerSetting(key);
        else await store.setServerSetting({ key, value, updatedAt });
      }
      await load();
    }
  };
}
export {
  ServerSettingsValidationError,
  createServerSettings
};
