import { Hono } from "hono";
import { z } from "zod";
import { rateLimiter } from "../../middleware/rate-limit.js";
import { resolveSessionParam } from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
import { errorBody, parseJsonBody } from "../../api-error.js";
import { nextCursorFrom, parseCursorQuery } from "./cursor-params.js";
const messageRoutes = new Hono();
const syncMessageSchema = z.object({
  id: z.string().optional(),
  role: z.enum(["user", "assistant", "system", "tool"]),
  content: z.string(),
  turnId: z.unknown().optional(),
  runtimeId: z.unknown().optional(),
  block: z.unknown().optional(),
  createdAt: z.string().optional()
});
const syncBodySchema = z.object({
  messages: z.array(syncMessageSchema)
});
function flattenMessage(m) {
  const meta = m.metadata ?? {};
  return {
    id: m.id,
    sessionId: m.sessionId,
    role: m.role,
    content: m.content,
    turnId: meta.turnId,
    runtimeId: meta.runtimeId,
    kind: meta.kind,
    block: meta.block,
    createdAt: m.createdAt
  };
}
messageRoutes.get("/:id/messages", rateLimiter({ max: 120 }), async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const messages = await store.listMessages(sessionId);
  return c.json({ items: messages.map(flattenMessage) });
});
messageRoutes.get(
  "/:id/messages/page",
  rateLimiter({ max: 120 }),
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const cursor = parseCursorQuery(c);
    if (!cursor.ok) {
      return c.json(
        errorBody("Invalid pagination cursor", { code: "invalid_cursor" }),
        400
      );
    }
    const { limit, before } = cursor;
    const messages = await store.listMessagesPage(sessionId, { limit, before });
    return c.json({
      items: messages.map(flattenMessage),
      nextCursor: nextCursorFrom(messages, limit)
    });
  }
);
messageRoutes.post(
  "/:id/messages/sync",
  rateLimiter({ max: 60 }),
  async (c) => {
    const store = c.get("store");
    const sessionId = c.req.param("id");
    const guard = await resolveSessionParam(c);
    if (!guard.ok) return guard.response;
    const parsed = await parseJsonBody(c, syncBodySchema);
    if (parsed instanceof Response) return parsed;
    return withLockedSessionMutation({
      c,
      store,
      sessionLock: c.get("sessionLock"),
      sessionId,
      expectedSession: guard.session,
      allowedStatuses: ["active"],
      mutate: async () => {
        await store.withTransaction(async (tx) => {
          const existingIds = new Set(
            await tx.listExistingMessageIds(
              sessionId,
              parsed.body.messages.flatMap((msg) => msg.id ? [msg.id] : [])
            )
          );
          for (const msg of parsed.body.messages) {
            if (msg.id && existingIds.has(msg.id)) continue;
            const id = msg.id ?? crypto.randomUUID();
            await tx.addMessage({
              id,
              sessionId,
              role: msg.role,
              content: msg.content,
              metadata: {
                turnId: msg.turnId,
                runtimeId: msg.runtimeId,
                block: msg.block
              },
              createdAt: msg.createdAt ?? (/* @__PURE__ */ new Date()).toISOString()
            });
            existingIds.add(id);
          }
        });
        return c.json({ ok: true });
      }
    });
  }
);
export {
  messageRoutes
};
