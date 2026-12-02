import {
  pluginDeclarations,
  resolvePluginDeclarations
} from "@covel/plugin-loader";
import {
  getRuntimeSpec,
  parseSlashCommandInvocation,
  parseStructuredSlashCommandInvocation,
  FRAMEWORK_PLUGIN_ID
} from "@covel/shared";
const FRAMEWORK_SLASH_COMMANDS = [
  {
    id: `${FRAMEWORK_PLUGIN_ID}:plugins`,
    pluginId: FRAMEWORK_PLUGIN_ID,
    source: "framework",
    sourceLabel: { zh: "\u6846\u67B6", en: "Framework" },
    name: "plugins",
    description: {
      zh: "\u67E5\u770B\u63D2\u4EF6\u6CE8\u518C\u80FD\u529B\u4E0E\u6700\u8FD1\u7684\u670D\u52A1\u8C03\u7528",
      en: "Inspect plugin registrations and recent service calls"
    },
    arguments: [{ name: "pluginId", type: "string" }],
    action: "slash-plugins"
  },
  {
    id: `${FRAMEWORK_PLUGIN_ID}:debug`,
    pluginId: FRAMEWORK_PLUGIN_ID,
    source: "framework",
    sourceLabel: { zh: "\u6846\u67B6", en: "Framework" },
    name: "debug",
    aliases: ["trace"],
    description: {
      zh: "\u6253\u5F00\u5F53\u524D\u4F1A\u8BDD\u7684\u8C03\u8BD5\u4E0E\u6267\u884C\u8DDF\u8E2A\u89C6\u56FE",
      en: "Open debug and execution traces for the current session"
    },
    action: "slash-debug",
    context: ["session", "active-runtimes", "models"]
  }
];
function mergePluginCommands(entry) {
  return resolvePluginDeclarations(pluginDeclarations(entry)).commands;
}
function buildSessionCommandList(activePluginIds, pluginRegistry) {
  const commands = [...FRAMEWORK_SLASH_COMMANDS];
  for (const pluginId of activePluginIds) {
    const entry = pluginRegistry.get(pluginId);
    if (!entry || entry.status === "error") continue;
    for (const command of mergePluginCommands(entry)) {
      commands.push({
        ...command,
        id: `${pluginId}:${command.name}`,
        pluginId,
        source: "plugin",
        sourceLabel: entry.summary.displayName ?? entry.summary.name
      });
    }
  }
  return commands;
}
function resolveSessionCommand(commandId, activePluginIds, pluginRegistry) {
  return buildSessionCommandList(activePluginIds, pluginRegistry).find(
    (command) => command.id === commandId
  );
}
function parseSessionCommandInvocation(command, request, invocationId) {
  const parsed = typeof request.input === "string" ? parseSlashCommandInvocation(command, request.input) : parseStructuredSlashCommandInvocation(command, request.args);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    invocation: {
      ...parsed.invocation,
      invocationId,
      commandId: command.id,
      source: typeof request.input === "string" ? "composer" : "plugin-ui"
    }
  };
}
function hasScope(scopes, scope) {
  return scopes?.includes(scope) === true;
}
function buildCommandEnvironment(args) {
  const scopes = args.command.context;
  if (!scopes || scopes.length === 0) return void 0;
  const includeModels = hasScope(scopes, "models");
  const includeRuntimes = includeModels || hasScope(scopes, "active-runtimes");
  return {
    capturedAt: (/* @__PURE__ */ new Date()).toISOString(),
    ...hasScope(scopes, "session") ? {
      session: {
        id: args.session.id,
        worldId: args.session.worldId,
        status: args.session.status,
        ...args.session.phase ? { phase: args.session.phase } : {},
        ...args.session.locale ? { locale: args.session.locale } : {}
      }
    } : {},
    ...includeRuntimes ? {
      activeRuntimes: args.activeRuntimes.map((runtime) => {
        const override = args.session.runtimeModelOverrides?.[runtime.name];
        const slot = override ?? runtime.model ?? "default";
        const resolved = includeModels ? args.resolveModel(runtime, override) : void 0;
        return {
          id: runtime.name,
          pluginId: runtime.pluginId,
          runtimeType: runtime.runtimeType ?? "agent",
          outputKind: runtime.outputKind ?? "system",
          ...getRuntimeSpec(runtime).stage ? { stage: getRuntimeSpec(runtime).stage } : {},
          outputContract: runtime.outputContract,
          ...includeModels ? {
            model: {
              slot,
              ...resolved ? { resolved } : {},
              source: override ? "session-override" : runtime.model ? "manifest" : "default"
            }
          } : {}
        };
      })
    } : {}
  };
}
export {
  buildCommandEnvironment,
  buildSessionCommandList,
  mergePluginCommands,
  parseSessionCommandInvocation,
  resolveSessionCommand
};
