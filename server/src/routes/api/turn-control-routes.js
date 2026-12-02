import { Hono } from "hono";
import { errorBody } from "../../api-error.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import {
  abortActiveTurn,
  steerActiveTurn
} from "./turn-control.js";
import { resolveSessionById } from "./session/session-guard.js";
import { getSessionExecutionStatus } from "./actions/execution-recovery.js";
const STEER_REFUSAL_MESSAGES = {
  no_active_turn: "No active turn to steer",
  steering_closed: "The active turn no longer takes interjections"
};
const turnControlRoutes = new Hono();
turnControlRoutes.get("/:id/execution", async (c) => {
  const sessionId = c.req.param("id");
  const store = c.get("store");
  const guard = await resolveSessionById(c, sessionId);
  if (!guard.ok) return guard.response;
  return c.json(
    await getSessionExecutionStatus(store, sessionId, c.get("sessionLock"))
  );
});
turnControlRoutes.post("/:id/steer", rateLimiter({ max: 30 }), async (c) => {
  const sessionId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) {
    return c.json(errorBody("message (non-empty string) is required"), 400);
  }
  const guard = await resolveSessionById(c, sessionId);
  if (!guard.ok) return guard.response;
  const steered = steerActiveTurn(sessionId, message);
  if ("refused" in steered) {
    return c.json(
      errorBody(STEER_REFUSAL_MESSAGES[steered.refused], {
        code: steered.refused
      }),
      409
    );
  }
  return c.json({ ok: true, turnId: steered.turnId });
});
turnControlRoutes.post("/:id/abort", rateLimiter({ max: 30 }), async (c) => {
  const sessionId = c.req.param("id");
  const guard = await resolveSessionById(c, sessionId);
  if (!guard.ok) return guard.response;
  const aborted = abortActiveTurn(sessionId);
  if (!aborted) {
    return c.json(errorBody("No active turn to abort"), 409);
  }
  return c.json({ ok: true, turnId: aborted.turnId });
});
export {
  turnControlRoutes
};
