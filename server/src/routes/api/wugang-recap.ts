import { Hono } from "hono";
import { errorBody } from "../../api-error.js";
import { wugangScope } from "../../wugang-memory.js";
import {
  projectWugangOffline,
  readWugangOfflineRecap,
} from "../../wugang-offline.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
import type { SessionRouteEnv } from "./session/route-env.js";
import { resolveSessionParam } from "./session/session-guard.js";

export const wugangRecapRoutes = new Hono<SessionRouteEnv>();

wugangRecapRoutes.get("/:id/wugang-recap", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const scope = wugangScope(resolved.session);
  const covelHome = c.get("covelHome");
  if (!scope || !covelHome)
    return c.json(errorBody("Recap not available"), 404);
  return c.json({ recap: readWugangOfflineRecap(covelHome, scope) });
});

wugangRecapRoutes.post("/:id/wugang-recap", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const covelHome = c.get("covelHome");
  const session = resolved.session;
  if (!wugangScope(session) || !covelHome) {
    return c.json(errorBody("Recap not available"), 404);
  }
  const store = c.get("store");
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId: session.id,
    expectedSession: session,
    allowedStatuses: "any",
    mutate: async (liveSession) =>
      c.json({
        recap: await projectWugangOffline(store, liveSession, covelHome),
      }),
  });
});
