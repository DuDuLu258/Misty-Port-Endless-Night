import { Hono } from "hono";
import { rateLimiter } from "../../middleware/rate-limit.js";
import { listBody } from "../../api-error.js";
import {
  concealTurnResultRecord,
  registeredConcealedRuntimeIds
} from "./concealed-runtimes.js";
import { resolveSessionParam } from "./session/session-guard.js";
const sessionTurnRoutes = new Hono();
sessionTurnRoutes.get("/:id/turns", rateLimiter({ max: 120 }), async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const rawLimit = Number.parseInt(c.req.query("limit") ?? "", 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : void 0;
  const store = c.get("store");
  const turns = await store.listTurnResults(resolved.session.id, limit);
  const concealed = registeredConcealedRuntimeIds(c.get("pluginRegistry"));
  return c.json(
    listBody(turns.map((turn) => concealTurnResultRecord(turn, concealed)))
  );
});
export {
  sessionTurnRoutes
};
