import { compareText, FRAMEWORK_PLUGIN_ID } from "@covel/shared";
import { Hono } from "hono";
import { z } from "zod";
import {
  pluginRuntimeManifests,
  getPluginTrustInfo
} from "@covel/plugin-loader";
import {
  RpcValidationError
} from "@covel/runtime";
import {
  resolveI18nText
} from "@covel/shared";
import { errorBody } from "../../api-error.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import {
  resolveSessionParam,
  sessionIncarnationIdentity
} from "./session/session-guard.js";
import { mergePluginCommands } from "./session/commands.js";
import { buildSessionPluginView } from "./session/plugins.js";
const CALL_WINDOW = 100;
const TOTAL_CALL_LIMIT = 500;
const FIELD_LIMIT = 256;
const TRUNCATION_MARKER = "...[truncated]";
function boundedField(value) {
  return value.length <= FIELD_LIMIT ? value : `${value.slice(0, FIELD_LIMIT - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}
class RecentPluginServiceCalls {
  entries = [];
  record(event) {
    if (!event.diagnosticScope) return;
    this.entries.push({
      sessionId: event.sessionId,
      scope: event.diagnosticScope,
      value: {
        callId: boundedField(event.callId),
        ...event.parentCallId ? { parentCallId: boundedField(event.parentCallId) } : {},
        ...event.turnId ? { turnId: boundedField(event.turnId) } : {},
        ...event.runtimeId ? { runtimeId: boundedField(event.runtimeId) } : {},
        callerPluginId: boundedField(event.callerPluginId),
        providerPluginId: boundedField(event.providerPluginId),
        name: boundedField(event.name),
        contract: boundedField(event.contract),
        ...event.extension ? {
          extension: {
            point: boundedField(event.extension.point),
            id: boundedField(event.extension.id),
            ...event.extension.slot ? { slot: boundedField(event.extension.slot) } : {}
          }
        } : {},
        durationMs: event.durationMs,
        completedAt: (/* @__PURE__ */ new Date()).toISOString(),
        outcome: event.outcome,
        ...event.errorCode ? { errorCode: boundedField(event.errorCode) } : {}
      }
    });
    if (this.entries.length > TOTAL_CALL_LIMIT) this.entries.shift();
  }
  list(session, pluginId) {
    const scope = sessionIncarnationIdentity(session);
    return this.entries.filter(
      (entry) => entry.sessionId === session.id && entry.scope === scope
    ).filter(
      ({ value }) => !pluginId || value.callerPluginId === pluginId || value.providerPluginId === pluginId
    ).slice(-CALL_WINDOW).reverse().map(({ value }) => structuredClone(value));
  }
}
const querySchema = z.object({
  pluginId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9][\w.-]*$/).optional()
}).strict();
function createPluginDiagnostics(deps) {
  const snapshot = (session, pluginId) => {
    const view = buildSessionPluginView(session, deps.registry, {
      isEntryPublished: deps.isEntryPublished,
      authorized: [...deps.registry.getAll().values()].filter(
        (entry) => getPluginTrustInfo(entry.id, entry.source).autoLoad || deps.isServerCodeApproved(session, entry.id)
      ).map((entry) => entry.id)
    });
    const sessionPlugins = new Map(view.items.map((item) => [item.id, item]));
    const hooks = deps.hooks.list();
    const actions = deps.rpc.list();
    const services = deps.services.list();
    const plugins = [...deps.registry.getAll().values()].filter((entry) => !pluginId || entry.id === pluginId).sort((a, b) => compareText(a.id, b.id)).map((entry) => {
      const plugin = sessionPlugins.get(entry.id);
      const available = plugin.active && plugin.serverCodeApproved && plugin.hostState !== "error";
      const ownActions = available ? actions.filter((action) => action.pluginId === entry.id).map(({ action }) => action).sort() : [];
      return {
        pluginId: entry.id,
        source: plugin.source,
        active: plugin.active,
        hostState: plugin.hostState,
        sessionState: plugin.sessionState,
        serverCodeApproved: plugin.serverCodeApproved,
        ...plugin.autoAdded ? { autoAdded: true } : {},
        ...plugin.rejection ? { rejection: plugin.rejection } : {},
        ...plugin.approvalRequired ? { approvalRequired: true } : {},
        ...plugin.error ? {
          error: "Plugin activation or loading failed; check the server log."
        } : {},
        ...plugin.registrationError ? { registrationError: plugin.registrationError } : {},
        runtimeIds: pluginRuntimeManifests(entry).map(
          ({ manifest }) => manifest.name
        ),
        registrations: {
          tools: available ? [...deps.tools.pluginTools.get(entry.id)?.keys() ?? []].sort() : [],
          hooks: available ? hooks.filter((hook) => hook.pluginId === entry.id).map(({ id, event }) => ({ id, event })) : [],
          actions: ownActions,
          extensions: available ? (deps.extensions?.list() ?? []).filter((extension) => extension.pluginId === entry.id).map(({ point, id, order, slot }) => ({
            point,
            id,
            order,
            slot
          })) : [],
          services: available ? services.filter((service) => service.pluginId === entry.id).map(({ name, contract }) => ({ name, contract })) : []
        },
        commands: entry.status === "error" ? [] : mergePluginCommands(entry).map(({ name, action }) => ({
          name,
          action,
          registered: ownActions.includes(action)
        }))
      };
    });
    const calls = deps.calls.list(session, pluginId);
    const counters = /* @__PURE__ */ new Map();
    for (const call of calls) {
      if (!call.extension) continue;
      const key = JSON.stringify([call.extension.point, call.providerPluginId]);
      const counter = counters.get(key) ?? {
        point: call.extension.point,
        providerPluginId: call.providerPluginId,
        total: 0,
        success: 0,
        error: 0,
        timeout: 0,
        cancelled: 0
      };
      counter.total++;
      counter[call.outcome]++;
      counters.set(key, counter);
    }
    return {
      sessionId: session.id,
      capturedAt: (/* @__PURE__ */ new Date()).toISOString(),
      plugins,
      calls,
      extensionCalls: [...counters.values()].sort(
        (a, b) => compareText(
          `${a.point}/${a.providerPluginId}`,
          `${b.point}/${b.providerPluginId}`
        )
      ),
      history: { scope: "process", limit: CALL_WINDOW }
    };
  };
  deps.rpc.registerFrameworkDefault(
    "slash-plugins",
    async (_payload, context) => {
      if (context.command?.commandId !== `${FRAMEWORK_PLUGIN_ID}:plugins`)
        throw new RpcValidationError(
          "Use the /plugins command to open plugin diagnostics"
        );
      const pluginId = context.command.args.pluginId;
      if (pluginId !== void 0 && (typeof pluginId !== "string" || !deps.registry.get(pluginId)))
        throw new RpcValidationError("Unknown plugin");
      return {
        ok: true,
        message: resolveI18nText(
          {
            "zh-CN": "\u6253\u5F00\u63D2\u4EF6\u6CE8\u518C\u4E0E\u670D\u52A1\u8C03\u7528\u8BCA\u65AD\u3002",
            en: "Open plugin registrations and service call diagnostics."
          },
          context.locale
        ),
        clientAction: {
          type: "open-plugin-diagnostics",
          ...pluginId ? { pluginId } : {}
        }
      };
    },
    {
      description: "Inspect plugin registrations without activating plugin code"
    }
  );
  const routes = new Hono();
  routes.get(
    "/:id/plugin-diagnostics",
    rateLimiter({ max: 120 }),
    async (c) => {
      const guard = await resolveSessionParam(c);
      if (!guard.ok) return guard.response;
      const { session_token: _sessionToken, ...query } = c.req.query();
      const parsed = querySchema.safeParse(query);
      if (!parsed.success)
        return c.json(errorBody("Invalid plugin diagnostics query"), 400);
      const { pluginId } = parsed.data;
      if (pluginId && !deps.registry.get(pluginId))
        return c.json(errorBody("Unknown plugin"), 404);
      c.header("Cache-Control", "no-store");
      return c.json(snapshot(guard.session, pluginId));
    }
  );
  return { routes, snapshot };
}
export {
  RecentPluginServiceCalls,
  createPluginDiagnostics
};
