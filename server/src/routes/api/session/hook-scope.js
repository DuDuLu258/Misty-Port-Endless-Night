import { pluginDeclarations } from "@covel/plugin-loader";
import { buildHookSettings } from "@covel/runtime";
import { loadSessionPluginUserSettings } from "../plugin-user-settings.js";
import { runnablePluginIds } from "./plugins.js";
async function loadSessionHookScope(args) {
  return buildSessionHookScope({
    pluginRegistry: args.pluginRegistry,
    activePluginIds: args.session.activePlugins,
    locale: args.session.locale,
    userSettings: await loadSessionPluginUserSettings(
      args.store,
      args.session,
      args.userSettings
    )
  });
}
function buildSessionHookScope(args) {
  const activePluginIds = new Set(
    args.pluginRegistry ? runnablePluginIds([...args.activePluginIds], args.pluginRegistry) : args.activePluginIds
  );
  const declarations = [...activePluginIds].flatMap((pluginId) => {
    const entry = args.pluginRegistry?.get(pluginId);
    return entry ? pluginDeclarations(entry).map(({ manifest }) => ({
      ...manifest,
      pluginId
    })) : [];
  });
  return {
    activePluginIds,
    settings: buildHookSettings(declarations, args.userSettings),
    ...args.locale === void 0 ? {} : { locale: args.locale }
  };
}
export {
  buildSessionHookScope,
  loadSessionHookScope
};
