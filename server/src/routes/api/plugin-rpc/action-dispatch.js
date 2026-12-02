import {
  approvalVerdictResponse,
  hasServerCodeGrant
} from "../approval-verdict.js";
import { sessionEventBus } from "../session/session-events.js";
import { withSettledExecutionLock } from "./settled-request.js";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import {
  createRpcHandlerStoreView,
  RpcDispatchError,
  RpcValidationError
} from "@covel/runtime";
import { FRAMEWORK_PLUGIN_ID, pluginMessagesFor } from "@covel/shared";
import { getPluginTrustInfo } from "@covel/plugin-loader";
import { sessionApprovalScope } from "../session/session-guard.js";
import {
  buildCommandEnvironment,
  parseSessionCommandInvocation,
  resolveSessionCommand
} from "../session/commands.js";
import { runTracedCommand } from "./command-trace.js";
import { errorBody } from "../../../api-error.js";
import { readLockedSession } from "../session/locked-mutation.js";
import {
  resolveSessionPluginSet,
  sessionPluginIds
} from "../session/plugins.js";
import { requireAccess } from "../../../host-profile.js";
async function dispatchPluginAction(c, session, body, resolvedCommand, commandInvocation, commandInvocationId) {
  const store = c.get("store");
  const executor = c.get("rpcExecutor");
  const sessionId = session.id;
  const action = body.kind === "command" ? resolvedCommand.action : body.action;
  const pluginId = body.kind === "command" ? resolvedCommand.pluginId : body.pluginId;
  const inactiveAction = (current) => {
    if (body.kind !== "action" || pluginId === FRAMEWORK_PLUGIN_ID) return;
    const set = resolveSessionPluginSet(
      current.activePlugins ?? [],
      c.get("pluginRegistry").getAll()
    );
    if (set.active.includes(pluginId)) return;
    const reason = set.rejected.find(
      (item) => item.pluginId === pluginId
    )?.reason;
    return c.json(
      errorBody(
        reason ? `plugin "${pluginId}" is unavailable in this session: ${reason}` : `plugin "${pluginId}" is not active in this session`,
        { code: "plugin_not_active" }
      ),
      404
    );
  };
  const actionPayload = body.kind === "command" ? commandInvocation : body.payload;
  const registry = c.get("rpcRegistry");
  const gate = c.get("rpcApprovalGate");
  const approvalScope = sessionApprovalScope(session, pluginId);
  const hasPendingPluginEntry = c.get("hasPendingPluginEntry");
  let entryTrust = "community";
  let entryDescription;
  let pendingEntryActivation = false;
  const pluginEntry = pluginId === FRAMEWORK_PLUGIN_ID ? void 0 : registry.getPluginAction(pluginId, action);
  if (pluginEntry) {
    entryTrust = pluginEntry.trustLevel;
    entryDescription = pluginEntry.description;
  } else if (pluginId === FRAMEWORK_PLUGIN_ID) {
    const fwEntry = registry.getFrameworkDefault(action);
    if (fwEntry) {
      entryTrust = fwEntry.trustLevel;
      entryDescription = fwEntry.description;
    } else {
      return c.json(
        errorBody(`unknown framework action "${action}"`, {
          code: "unknown_action"
        }),
        404
      );
    }
  } else if (hasPendingPluginEntry?.(pluginId)) {
    const source = c.get("pluginRegistry").get(pluginId)?.source;
    entryTrust = getPluginTrustInfo(pluginId, source).source;
    pendingEntryActivation = true;
  } else {
    return c.json(
      errorBody(`unknown action "${action}" for plugin "${pluginId}"`, {
        code: "unknown_action"
      }),
      404
    );
  }
  const inactive = inactiveAction(session);
  if (inactive) return inactive;
  if (entryTrust === "community") {
    const operatorDenied = requireAccess(c, "plugin.community");
    if (operatorDenied) return operatorDenied;
  }
  const needsServerCodeGrant = entryTrust === "community" && !hasServerCodeGrant(gate, session, pluginId);
  const approvalAction = needsServerCodeGrant || pendingEntryActivation ? COMMUNITY_SERVER_CODE_ACTION : action;
  const verdict = gate.evaluate({
    sessionId,
    sessionScope: approvalScope,
    pluginId,
    action: approvalAction,
    payload: actionPayload,
    trustLevel: entryTrust,
    description: approvalAction === COMMUNITY_SERVER_CODE_ACTION ? `Load server-side code for community plugin ${pluginId}` : entryDescription
  });
  const verdictResponse = approvalVerdictResponse(c, verdict, {
    message: (limit) => `approval queue is full (limit ${limit}); try again after resolving pending approvals`,
    code: "queue_full"
  });
  if (verdictResponse) return verdictResponse;
  if (pendingEntryActivation || needsServerCodeGrant) {
    if (pendingEntryActivation) {
      await c.get("activatePluginServerCode")?.(pluginId, sessionId);
      const activatedEntry = registry.getPluginAction(pluginId, action);
      if (!activatedEntry) {
        return c.json(
          errorBody(`unknown action "${action}" for plugin "${pluginId}"`, {
            code: "unknown_action"
          }),
          404
        );
      }
      entryTrust = activatedEntry.trustLevel;
      entryDescription = activatedEntry.description;
    }
    const actionVerdict = gate.evaluate({
      sessionId,
      sessionScope: approvalScope,
      pluginId,
      action,
      payload: actionPayload,
      trustLevel: entryTrust,
      description: entryDescription
    });
    const actionVerdictResponse = approvalVerdictResponse(c, actionVerdict, {
      message: (limit) => `approval queue is full (limit ${limit}); try again after resolving pending approvals`,
      code: "queue_full"
    });
    if (actionVerdictResponse) return actionVerdictResponse;
  }
  try {
    const dispatchAction = async () => {
      const liveSession = await readLockedSession({
        c,
        store,
        sessionId,
        expectedSession: session,
        allowedStatuses: ["active"]
      });
      if (liveSession instanceof Response) return liveSession;
      if (entryTrust === "community" && sessionApprovalScope(liveSession, pluginId) !== approvalScope) {
        return c.json(
          errorBody("approval scope changed while the request was waiting", {
            code: "approval_scope_changed"
          }),
          409
        );
      }
      const inactive2 = inactiveAction(liveSession);
      if (inactive2) return inactive2;
      let liveCommand = resolvedCommand;
      let liveInvocation = commandInvocation;
      let activeRuntimes = [];
      if (body.kind === "command") {
        liveCommand = resolveSessionCommand(
          body.commandId,
          sessionPluginIds(liveSession, c.get("pluginRegistry")),
          c.get("pluginRegistry")
        );
        if (!liveCommand || liveCommand.pluginId !== pluginId || liveCommand.action !== action) {
          return c.json(
            errorBody(
              `command "${body.commandId}" changed while the request was waiting`,
              { code: "command_changed" }
            ),
            409
          );
        }
        const parsed = parseSessionCommandInvocation(
          liveCommand,
          body,
          commandInvocationId
        );
        if (!parsed.ok) {
          return c.json(
            errorBody(parsed.message, {
              code: parsed.code.replaceAll("-", "_")
            }),
            400
          );
        }
        liveInvocation = parsed.invocation;
        const pluginRegistry2 = c.get("pluginRegistry");
        pluginRegistry2.syncSessionActivations(
          sessionId,
          liveSession.activePlugins ?? []
        );
        activeRuntimes = pluginRegistry2.getActiveRuntimes(sessionId);
      }
      const environment = liveCommand ? buildCommandEnvironment({
        command: liveCommand,
        session: liveSession,
        activeRuntimes,
        resolveModel: c.get("resolveModel")
      }) : void 0;
      const dispatch = () => {
        const rpcStore = createRpcHandlerStoreView(store, {
          sessionId,
          pluginId
        });
        const messages = pluginMessagesFor(
          c.get("pluginRegistry")?.get(pluginId)?.messages,
          liveSession.locale
        );
        return executor.dispatch(
          {
            pluginId,
            action,
            payload: body.kind === "command" ? liveInvocation : body.payload
          },
          // session.locale lets a handler localize the text it produces.
          {
            sessionId,
            store: rpcStore,
            locale: liveSession.locale,
            ...messages ? { messages } : {},
            ...liveInvocation ? { command: liveInvocation } : {},
            ...environment ? { environment } : {}
          }
        );
      };
      const eventBus = c.get("eventBus");
      const dispatched = liveCommand && liveInvocation ? await runTracedCommand({
        store,
        ...eventBus ? { eventBus: sessionEventBus(eventBus, liveSession) } : {},
        sessionId,
        command: liveCommand,
        invocation: liveInvocation,
        dispatch
      }) : await dispatch();
      if (!liveCommand) return { dispatched };
      const postSession = await store.getSession(sessionId);
      if (!postSession) return { dispatched };
      const pluginRegistry = c.get("pluginRegistry");
      pluginRegistry.syncSessionActivations(
        sessionId,
        postSession.activePlugins ?? []
      );
      const postEnvironment = buildCommandEnvironment({
        command: liveCommand,
        session: postSession,
        activeRuntimes: pluginRegistry.getActiveRuntimes(sessionId),
        resolveModel: c.get("resolveModel")
      });
      return { dispatched, environment: postEnvironment };
    };
    const actionSessionLock = c.get("sessionLock");
    const dispatchResult = actionSessionLock ? await withSettledExecutionLock(c, sessionId, dispatchAction) : await dispatchAction();
    if (dispatchResult instanceof Response) return dispatchResult;
    return c.json({
      status: "ok",
      result: dispatchResult.dispatched.result,
      ...dispatchResult.environment ? { environment: dispatchResult.environment } : {}
    });
  } catch (err) {
    if (err instanceof RpcValidationError) {
      return c.json(errorBody(err.message), 400);
    }
    if (err instanceof RpcDispatchError && err.code !== "handler-threw") {
      const httpStatus = err.code === "unknown-action" ? 404 : err.code === "handler-timeout" ? 504 : 500;
      return c.json(
        errorBody(err.message, { code: err.code.replaceAll("-", "_") }),
        httpStatus
      );
    }
    throw err;
  }
}
export {
  dispatchPluginAction
};
