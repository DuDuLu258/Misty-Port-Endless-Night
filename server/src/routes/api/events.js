import { sessionEventBus } from "./session/session-events.js";
import { Hono } from "hono";
import { z } from "zod";
import { isEnvTruthy, readRuntimeEnv } from "@covel/shared";
import { errorBody, okBody, parseJsonBody } from "../../api-error.js";
import { resolveSessionById } from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
const eventRoutes = new Hono();
eventRoutes.post("/emit", async (c) => {
  const debugEnabled = isEnvTruthy("ENABLE_DEBUG_PAGE");
  const isProduction = readRuntimeEnv().nodeEnv === "production";
  if (isProduction && !debugEnabled) {
    return c.json(errorBody("Event injection is disabled in production"), 403);
  }
  const eventBus = c.get("eventBus");
  const parsed = await parseJsonBody(
    c,
    z.object({
      topic: z.string().min(1),
      sessionId: z.string().min(1),
      payload: z.record(z.string(), z.unknown()).nullish()
    })
  );
  if (parsed instanceof Response) return parsed;
  const body = parsed.body;
  if (body.topic === "session.invalidated" || body.payload?._subType === "session.invalidated") {
    return c.json(
      errorBody("Session invalidation is reserved for lifecycle control"),
      400
    );
  }
  const store = c.get("store");
  const guard = await resolveSessionById(c, body.sessionId);
  if (!guard.ok) return guard.response;
  const session = guard.session;
  const message = {
    id: crypto.randomUUID(),
    type: "event",
    topic: body.topic,
    payload: body.payload ?? {},
    sessionId: body.sessionId,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId: body.sessionId,
    expectedSession: session,
    allowedStatuses: ["active"],
    mutate: async () => {
      sessionEventBus(eventBus, session).emit(message);
      await eventBus.flush();
      return c.json(okBody({ id: message.id }));
    }
  });
});
export {
  eventRoutes
};
