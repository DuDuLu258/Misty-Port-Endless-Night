import { isRecord } from "../../lib/is-record.js";
import { compareText } from "@covel/shared";
import { Hono } from "hono";
import { buildSessionDiscoverySnapshot } from "./discovery.js";
import { nextCursorFrom, parseCursorQuery } from "./cursor-params.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import { errorBody } from "../../api-error.js";
import { resolveSessionParam } from "./session/session-guard.js";
const TRACE_PAGE_EVENT_LIMIT = 400;
const TRACE_FULL_EVENT_LIMIT = 5e3;
const SLOW_TRACE_WARNING_MS = 1e3;
function buildTurnSummaries(events) {
  const turnMap = /* @__PURE__ */ new Map();
  for (const evt of events) {
    const turnId = evt.turnId || "__unknown__";
    const arr = turnMap.get(turnId);
    if (arr) arr.push(evt);
    else turnMap.set(turnId, [evt]);
  }
  return Array.from(turnMap.entries()).map(([turnId, turnEvents]) => {
    const sorted = turnEvents.sort(
      (a, b) => compareText(a.timestamp, b.timestamp)
    );
    const firstEvt = sorted[0];
    const lastEvt = sorted.at(-1);
    const payload = firstEvt.payload;
    const flowId = payload?.flowId ?? "";
    const traceId = firstEvt.traceId ?? "";
    return {
      turnId,
      flowId,
      traceId,
      startedAt: firstEvt.timestamp,
      completedAt: lastEvt.timestamp,
      eventCount: sorted.length,
      events: sorted
    };
  }).sort((a, b) => compareText(a.startedAt, b.startedAt));
}
const traceRoutes = new Hono();
async function readTraceWindow(c, sessionId) {
  const store = c.get("store");
  const cursor = parseCursorQuery(c);
  if (!cursor.ok) return void 0;
  const events = await store.listTraceEventsPage(sessionId, {
    limit: TRACE_FULL_EVENT_LIMIT,
    before: cursor.before
  });
  const discovery = cursor.before ? void 0 : await buildSessionDiscoverySnapshot({
    isEntryPublished: c.get("isPluginEntryPublished"),
    store,
    registry: c.get("pluginRegistry"),
    sessionId,
    builtinToolNames: c.get("builtinToolNames")
  });
  return {
    events,
    nextCursor: nextCursorFrom(events, TRACE_FULL_EVENT_LIMIT),
    ...discovery ? { discovery } : {}
  };
}
function invalidCursor(c) {
  return c.json(
    errorBody("Invalid pagination cursor", { code: "invalid_cursor" }),
    400
  );
}
traceRoutes.get("/:sessionId", rateLimiter({ max: 120 }), async (c) => {
  const sessionId = c.req.param("sessionId");
  const guard = await resolveSessionParam(c, "sessionId");
  if (!guard.ok) return guard.response;
  const window = await readTraceWindow(c, sessionId);
  if (!window) return invalidCursor(c);
  const { events, ...rest } = window;
  return c.json({
    sessionId,
    count: events.length,
    ...rest,
    events: toApiTraceEvents(events)
  });
});
traceRoutes.get("/:sessionId/turns", rateLimiter({ max: 120 }), async (c) => {
  const sessionId = c.req.param("sessionId");
  const guard = await resolveSessionParam(c, "sessionId");
  if (!guard.ok) return guard.response;
  const window = await readTraceWindow(c, sessionId);
  if (!window) return invalidCursor(c);
  const { events, ...rest } = window;
  return c.json({
    sessionId,
    ...rest,
    turns: buildTurnSummaries(toApiTraceEvents(events))
  });
});
traceRoutes.get(
  "/:sessionId/turns/page",
  rateLimiter({ max: 120 }),
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("sessionId");
    const guard = await resolveSessionParam(c, "sessionId");
    if (!guard.ok) return guard.response;
    const cursor = parseCursorQuery(c, TRACE_PAGE_EVENT_LIMIT);
    if (!cursor.ok) return invalidCursor(c);
    const { limit, before } = cursor;
    const events = await store.listTraceEventsPage(sessionId, {
      limit,
      before
    });
    const discovery = before ? void 0 : await buildSessionDiscoverySnapshot({
      isEntryPublished: c.get("isPluginEntryPublished"),
      store,
      registry: c.get("pluginRegistry"),
      sessionId,
      builtinToolNames: c.get("builtinToolNames")
    });
    return c.json({
      sessionId,
      turns: buildTurnSummaries(toApiTraceEvents(events)),
      nextCursor: nextCursorFrom(events, limit),
      ...discovery ? { discovery } : {}
    });
  }
);
function toApiTraceEvents(records) {
  const contexts = buildRuntimeDiagnosticContexts(records);
  return records.map(
    (record, eventOrder) => toApiTraceEvent(record, contexts, eventOrder)
  );
}
function toApiTraceEvent(record, contexts, eventOrder) {
  const payload = record.payload ?? {};
  const runtimeId = readString(payload, "runtimeId");
  const runtimeContext = runtimeId ? contexts.get(runtimeDiagnosticKey(record.turnId, runtimeId)) : void 0;
  return {
    id: record.id,
    eventOrder,
    type: record.type,
    requestId: payload.requestId ?? "",
    traceId: record.traceId ?? "",
    sessionId: record.sessionId,
    turnId: record.turnId ?? "",
    flowId: payload.flowId ?? "",
    seq: payload.seq ?? 0,
    timestamp: record.createdAt,
    diagnostic: buildTraceDiagnostic(record.type, payload, runtimeContext),
    payload
  };
}
function buildRuntimeDiagnosticContexts(records) {
  const contexts = /* @__PURE__ */ new Map();
  for (const record of records) {
    const payload = record.payload ?? {};
    const runtimeId = readString(payload, "runtimeId");
    if (!runtimeId) continue;
    const key = runtimeDiagnosticKey(record.turnId, runtimeId);
    const current = contexts.get(key);
    const pluginId = readString(payload, "pluginId");
    const stage = readString(payload, "stage");
    contexts.set(key, {
      ...current?.pluginId ? { pluginId: current.pluginId } : pluginId ? { pluginId } : {},
      ...current?.stage ? { stage: current.stage } : stage ? { stage } : {}
    });
  }
  return contexts;
}
function runtimeDiagnosticKey(turnId, runtimeId) {
  return `${turnId}\0${runtimeId}`;
}
function buildTraceDiagnostic(type, payload, runtimeContext) {
  const displayType = type;
  const runtimeId = readString(payload, "runtimeId");
  const pluginId = readString(payload, "pluginId") ?? runtimeContext?.pluginId;
  const stage = readString(payload, "stage") ?? runtimeContext?.stage;
  const provider = readString(payload, "provider");
  const model = readString(payload, "model");
  const slot = readString(payload, "slot");
  const operation = readString(payload, "toolName") ?? readString(payload, "method") ?? readString(payload, "hookName");
  const attempt = readNumber(payload, "attempt");
  const durationMs = readNumber(payload, "durationMs");
  const startedAt = readString(payload, "startedAt");
  const error = buildTraceError(displayType, payload);
  const warning = buildSlowWarning(displayType, durationMs, error);
  const tool = buildToolDiagnostic(displayType, payload);
  const prompt = buildPromptDiagnostic(displayType, payload);
  return {
    displayType,
    severity: error ? "error" : warning ? "warning" : "info",
    ...runtimeId ? { runtimeId } : {},
    ...pluginId ? { pluginId } : {},
    ...stage ? { stage } : {},
    ...operation ? { operation } : {},
    ...provider ? { provider } : {},
    ...model ? { model } : {},
    ...slot ? { slot } : {},
    ...attempt != null ? { attempt } : {},
    ...durationMs != null ? { durationMs } : {},
    ...startedAt ? { startedAt } : {},
    ...error ? { error } : {},
    ...warning ? { warning } : {},
    ...tool ? { tool } : {},
    ...prompt ? { prompt } : {}
  };
}
function buildSlowWarning(displayType, durationMs, error) {
  if (error || durationMs == null || durationMs < SLOW_TRACE_WARNING_MS) {
    return void 0;
  }
  const slowTypes = /* @__PURE__ */ new Set([
    "llm.responded",
    "gateway.responded",
    "utils.fetch.responded",
    "tool.completed",
    "runtime.completed",
    "function.completed"
  ]);
  return slowTypes.has(displayType) ? { code: "slow", thresholdMs: SLOW_TRACE_WARNING_MS } : void 0;
}
function buildToolDiagnostic(displayType, payload) {
  if (!displayType.startsWith("tool.")) return void 0;
  const directArgs = hasOwn(payload, "arguments");
  const directResult = hasOwn(payload, "result");
  const name = readString(payload, "toolName");
  const callId = readString(payload, "toolCallId");
  const durationMs = readNumber(payload, "durationMs");
  const success = typeof payload.success === "boolean" ? payload.success : displayType === "tool.completed" ? true : displayType === "tool.failed" ? false : void 0;
  return {
    ...name ? { name } : {},
    ...callId ? { callId } : {},
    argumentsAvailable: directArgs,
    ...directArgs ? { argumentsPath: "payload.arguments" } : {},
    resultAvailable: directResult,
    ...directResult ? { resultPath: "payload.result" } : {},
    ...success == null ? {} : { success },
    ...durationMs == null ? {} : { durationMs }
  };
}
function buildTraceError(displayType, payload) {
  const finishReason = readString(payload, "finishReason");
  const isFailure = displayType.endsWith(".failed") || displayType === "error.occurred" || displayType === "proposal.failed" || displayType === "runtime.completed" && readString(payload, "status") === "failed" || displayType === "turn.completed" && payload.committed === false || displayType === "llm.responded" && finishReason === "error";
  if (!isFailure) return void 0;
  const message = readString(payload, "error") ?? readString(payload, "message") ?? readString(payload, "reason") ?? readString(payload, "detail") ?? displayType;
  const code = readString(payload, "code");
  const details = payload.details;
  return {
    message,
    ...code ? { code } : {},
    ...details != null ? { details } : {}
  };
}
function buildPromptDiagnostic(displayType, payload) {
  if (displayType !== "llm.calling" && displayType !== "gateway.calling") {
    return void 0;
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : void 0;
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  if (messages) {
    const roles = [];
    let promptChars = 0;
    for (const message of messages) {
      if (!isRecord(message)) continue;
      if (typeof message.role === "string" && !roles.includes(message.role)) {
        roles.push(message.role);
      }
      promptChars += valueLength(message.content);
    }
    return {
      contentAvailable: true,
      messageCount: messages.length,
      promptChars,
      roles,
      toolCount: tools.length,
      contentPath: "payload.messages"
    };
  }
  return {
    contentAvailable: false,
    messageCount: readNumber(payload, "messageCount") ?? 0,
    promptChars: readNumber(payload, "promptChars") ?? 0,
    roles: [],
    toolCount: tools.length
  };
}
function readString(payload, key) {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : void 0;
}
function readNumber(payload, key) {
  const value = payload[key];
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function hasOwn(value, key) {
  return value != null && Object.prototype.hasOwnProperty.call(value, key);
}
function valueLength(value) {
  if (typeof value === "string") return value.length;
  if (value == null) return 0;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}
export {
  TRACE_FULL_EVENT_LIMIT,
  traceRoutes
};
