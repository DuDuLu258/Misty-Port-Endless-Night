import {
  getPluginTrustInfo
} from "@covel/plugin-loader";
import { pluginMessagesFor } from "@covel/shared";
import {
  normalizeFormRefusal,
  validatePluginHookRegistration
} from "@covel/runtime";
import {
  shortId,
  shortIdBatch,
  tool,
  withPendingProposals
} from "@covel/tools";
import { z } from "zod";
import { createEntryHttp, withCallSignal } from "./entry-http.js";
import { registerNamespaced } from "./plugin-wires.js";
import { PluginRegistrationError } from "./plugin-registration-error.js";
import { runnablePluginIds } from "../session/plugins.js";
const rpcOptionsSchema = z.object({
  description: z.string().optional(),
  trustLevel: z.enum(["builtin", "community"]).optional()
}).strict();
function validateOptions(schema, operation, options) {
  const result = schema.safeParse(options === void 0 ? {} : options);
  if (!result.success)
    throw new PluginRegistrationError(
      operation,
      result.error.issues.map(
        (issue) => `${issue.path.join(".") || "options"}: ${issue.message}`
      ).join("; ")
    );
}
function buildEntryApi(params, pluginId, batch, provideExtension, httpPermissions) {
  const {
    discoveryMap,
    store,
    tools,
    hookPipeline,
    rpcRegistry,
    isCommunityHookApproved
  } = params;
  let hookSeq = 0;
  const trustInfo = getPluginTrustInfo(
    pluginId,
    discoveryMap.get(pluginId)?.source
  );
  const pluginTrust = trustInfo.source;
  const isCommunity = pluginTrust === "community";
  const http = createEntryHttp(pluginId, isCommunity, httpPermissions);
  const ownUtils = (context) => isCommunity && context.utils ? { ...context, utils: withCallSignal(http, context.signal) } : context;
  const toolkit = {
    tool,
    z,
    shortId,
    shortIdBatch,
    withPendingProposals
  };
  return {
    pluginId,
    provideExtension(point, id, definition) {
      provideExtension(point, id, {
        ...definition,
        handler: (input, context) => definition.handler(input, ownUtils(context))
      });
    },
    signal: batch.signal,
    onDispose(cleanup) {
      batch.onDispose(cleanup);
    },
    toolkit,
    http,
    registerService(definition) {
      if (!params.services)
        throw new Error("Plugin service registry is unavailable");
      batch.stage(() => {
        try {
          batch.track(
            params.services.register(pluginId, {
              ...definition,
              handler: (input, context) => batch.invoke(
                () => definition.handler(input, ownUtils(context))
              )
            })
          );
        } catch (error) {
          throw new PluginRegistrationError(
            "registerService",
            error instanceof Error ? error.message : String(error)
          );
        }
      });
    },
    registerTool(toolModule) {
      batch.stage(() => {
        try {
          batch.track(
            tools.registerPlugin(pluginId, {
              ...toolModule,
              execute: (input, context) => batch.invoke(() => toolModule.execute(input, context))
            })
          );
        } catch (error) {
          throw new PluginRegistrationError(
            "registerTool",
            error instanceof Error ? error.message : String(error)
          );
        }
      });
    },
    on(event, handler, options) {
      batch.stage(() => {
        validatePluginHookRegistration(
          event,
          handler,
          options,
          (message) => new PluginRegistrationError("on", message)
        );
        hookSeq += 1;
        const sessionGuardedHandler = async (ctx, payload) => {
          if (pluginTrust === "community" && !await isCommunityHookApproved?.(ctx.sessionId, pluginId)) {
            return { action: "continue" };
          }
          ctx.signal?.throwIfAborted();
          return batch.invoke(() => handler(ctx, payload));
        };
        batch.track(
          hookPipeline.register({
            id: `${pluginId}:${event}:entry#${hookSeq}`,
            event,
            pluginId,
            handler: sessionGuardedHandler,
            ...options?.match ? { match: options.match } : {},
            ...typeof options?.timeoutMs === "number" ? { timeoutMs: options.timeoutMs } : {},
            ...options?.enforce ? { enforce: options.enforce } : {}
          })
        );
      });
    },
    registerRpc(action, handler, options) {
      batch.stage(() => {
        validateOptions(rpcOptionsSchema, "registerRpc", options);
        if (typeof action !== "string" || !action.trim() || typeof handler !== "function") {
          throw new PluginRegistrationError(
            "registerRpc",
            "expected a non-empty action name and a handler function"
          );
        }
        if (rpcRegistry.getPluginAction(pluginId, action)) {
          throw new PluginRegistrationError(
            "registerRpc",
            `action "${action}" is already registered in this plugin`
          );
        }
        batch.track(
          rpcRegistry.registerPluginHandler(
            pluginId,
            action,
            (request, context) => batch.invoke(() => handler(request, context)),
            options ?? {},
            pluginTrust
          )
        );
      });
    },
    registerFormValidator(name, validator) {
      if (typeof name !== "string" || !name.trim() || typeof validator !== "function")
        throw new PluginRegistrationError(
          "registerFormValidator",
          "expected a name and validator function"
        );
      batch.stage(() => {
        batch.track(
          rpcRegistry.registerFormValidator(pluginId, name, async (request) => {
            const session = await store.getSession(request.sessionId);
            if (!session) throw new Error("Form provider is not active");
            const runnable = params.pluginRegistry ? runnablePluginIds(session.activePlugins, params.pluginRegistry) : session.activePlugins;
            if (!runnable.includes(pluginId))
              throw new Error("Form provider is not active");
            if (pluginTrust === "community" && !await params.isCommunityServerCodeApproved?.(
              request.sessionId,
              pluginId
            )) {
              throw new Error("Form provider requires server-code approval");
            }
            const messages = pluginMessagesFor(
              params.pluginRegistry?.get(pluginId)?.messages,
              session.locale
            );
            const refusal = await batch.invoke(
              () => validator(
                Object.freeze(structuredClone(request.values)),
                structuredClone(request.data),
                Object.freeze({
                  locale: session.locale,
                  ...messages ? { messages } : {}
                })
              )
            );
            return normalizeFormRefusal(refusal);
          })
        );
      });
    },
    registerWires(wires) {
      batch.stage(() => {
        if (!wires || typeof wires !== "object" || Array.isArray(wires)) {
          throw new PluginRegistrationError(
            "registerWires",
            "expected { image?, speech?, transcription?, music?, text? }"
          );
        }
        registerNamespaced(
          pluginId,
          wires,
          (dispose) => batch.track(dispose),
          (fn) => batch.invoke(fn),
          pluginTrust === "builtin"
        );
      });
    }
  };
}
export {
  buildEntryApi
};
