import { Hono } from "hono";
import { resolveSessionParam } from "./session/session-guard.js";
import { errorBody } from "../../api-error.js";
import {
  concealRuntimeOutputRecord,
  registeredConcealedRuntimeIds
} from "./concealed-runtimes.js";
const runtimeOutputRoutes = new Hono();
function parseLimit(raw) {
  if (!raw) return void 0;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return void 0;
  return n;
}
runtimeOutputRoutes.get("/:id/runtime-outputs", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const runtimeId = c.req.query("runtimeId") || void 0;
  const pluginId = c.req.query("pluginId") || void 0;
  const sinceTimestamp = c.req.query("since") || void 0;
  const limit = parseLimit(c.req.query("limit"));
  const items = await store.listRuntimeOutputs(sessionId, {
    runtimeId,
    pluginId,
    sinceTimestamp,
    limit
  });
  const concealed = registeredConcealedRuntimeIds(c.get("pluginRegistry"));
  return c.json({
    items: items.map((item) => concealRuntimeOutputRecord(item, concealed))
  });
});
runtimeOutputRoutes.get("/:id/runtime-outputs/:outputId", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const outputId = c.req.param("outputId");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const record = await store.getRuntimeOutput(sessionId, outputId);
  if (!record) {
    return c.json(errorBody(`Runtime output not found: ${outputId}`), 404);
  }
  return c.json(
    concealRuntimeOutputRecord(
      record,
      registeredConcealedRuntimeIds(c.get("pluginRegistry"))
    )
  );
});
runtimeOutputRoutes.get(
  "/:id/runtime-outputs/:outputId/full-prompt",
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("id");
    const outputId = c.req.param("outputId");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const record = await store.getRuntimeOutput(sessionId, outputId);
    if (!record) {
      return c.json(errorBody(`Runtime output not found: ${outputId}`), 404);
    }
    const turnMessages = await store.listTurnMessages(sessionId);
    const targetTurnId = record.turnId;
    let cutoffIndex = -1;
    for (let i = turnMessages.length - 1; i >= 0; i--) {
      if (turnMessages[i].turnId === targetTurnId) {
        cutoffIndex = i;
        break;
      }
    }
    const relevantMessages = cutoffIndex >= 0 ? turnMessages.slice(0, cutoffIndex + 1) : turnMessages;
    const history = relevantMessages.filter((m) => m.compactedAtTurnId == null).map((m) => ({
      role: m.role,
      content: m.content
    }));
    return c.json({
      runtimeOutputId: record.id,
      runtimeId: record.runtimeId,
      turnId: record.turnId,
      messages: history,
      note: "Best-effort rebuild from turn_messages. The system prompt and injected segments are NOT included \u2014 use trace_events for an exact reconstruction."
    });
  }
);
runtimeOutputRoutes.get("/:id/interaction-records", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const type = c.req.query("type") || void 0;
  const source = c.req.query("source") || void 0;
  const targetPluginId = c.req.query("targetPluginId") || void 0;
  const limit = parseLimit(c.req.query("limit"));
  const items = await store.listInteractionRecords(sessionId, {
    type,
    source,
    targetPluginId,
    limit
  });
  return c.json({ items });
});
export {
  runtimeOutputRoutes
};
