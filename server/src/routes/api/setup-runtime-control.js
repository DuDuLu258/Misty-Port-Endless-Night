import { Hono } from "hono";
import { updateSetupRuntimeStates } from "@covel/runtime";
import { retrySetup, waiveSetup } from "@covel/shared";
import { errorBody, readJsonBody } from "../../api-error.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import { resolveSessionParam } from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
const setupRuntimeControlRoutes = new Hono();
const WAIVE_WARNING = "Setup was skipped by the player after repeated failures; this plugin is running in a degraded state.";
async function applyTransition(args) {
  const { store, sessionId, runtimeId, result } = args;
  if (result.noop) return;
  await updateSetupRuntimeStates(
    store,
    sessionId,
    (/* @__PURE__ */ new Date()).toISOString(),
    () => ({ [runtimeId]: result.next })
  );
}
setupRuntimeControlRoutes.post(
  "/:id/setup/:runtimeId/retry",
  rateLimiter({ max: 30 }),
  async (c) => {
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const store = c.get("store");
    const runtimeId = c.req.param("runtimeId");
    return withLockedSessionMutation({
      c,
      store,
      sessionLock: c.get("sessionLock"),
      sessionId: guard.session.id,
      expectedSession: guard.session,
      allowedStatuses: ["active"],
      mutate: async (live) => {
        const result = retrySetup(live.setupRuntimes[runtimeId]);
        if (!result.ok) return c.json(errorBody(result.reason), 409);
        await applyTransition({
          store,
          sessionId: live.id,
          runtimeId,
          result
        });
        return c.json({ ok: true, runtimeId, state: result.next });
      }
    });
  }
);
setupRuntimeControlRoutes.post(
  "/:id/setup/:runtimeId/waive",
  rateLimiter({ max: 30 }),
  async (c) => {
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const store = c.get("store");
    const runtimeId = c.req.param("runtimeId");
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    if (parsed.body.confirm !== true) {
      return c.json(
        errorBody("waive requires an explicit { confirm: true } body", {
          code: "confirm_required"
        }),
        400
      );
    }
    return withLockedSessionMutation({
      c,
      store,
      sessionLock: c.get("sessionLock"),
      sessionId: guard.session.id,
      expectedSession: guard.session,
      allowedStatuses: ["active"],
      mutate: async (live) => {
        const result = waiveSetup(
          live.setupRuntimes[runtimeId],
          (/* @__PURE__ */ new Date()).toISOString(),
          WAIVE_WARNING
        );
        if (!result.ok) return c.json(errorBody(result.reason), 409);
        await applyTransition({
          store,
          sessionId: live.id,
          runtimeId,
          result
        });
        return c.json({ ok: true, runtimeId, state: result.next });
      }
    });
  }
);
export {
  setupRuntimeControlRoutes
};
