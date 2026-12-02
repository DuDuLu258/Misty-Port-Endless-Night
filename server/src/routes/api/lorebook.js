import { scheduleMemoryIngest } from "./commit-execution.js";
import { Hono } from "hono";
import { z } from "zod";
import { resolveSessionParam } from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
import { errorBody, listBody, okBody, readJsonBody } from "../../api-error.js";
const lorebookRoutes = new Hono();
const entryBodySchema = z.strictObject({
  id: z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/),
  content: z.string().min(1).max(65536),
  keys: z.array(z.string().max(128)).max(64).optional(),
  strategy: z.enum(["constant", "selective"]).optional(),
  position: z.string().min(1).max(64).optional(),
  insertionOrder: z.number().finite().optional(),
  enabled: z.boolean().optional(),
  extra: z.unknown().optional()
});
lorebookRoutes.get("/:id/lorebook", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const entries = await store.listSessionLorebookEntries(sessionId);
  return c.json(listBody(entries));
});
lorebookRoutes.post("/:id/lorebook", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const json = await readJsonBody(c);
  if (json instanceof Response) return json;
  const raw = json.body;
  const parsed = entryBodySchema.safeParse(raw);
  if (!parsed.success) {
    return c.json(errorBody("Invalid lorebook entry body"), 400);
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const entry = toLorebookRecord(sessionId, parsed.data, now, now);
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId,
    expectedSession: guard.session,
    allowedStatuses: ["active"],
    mutate: async () => {
      const existing = await store.getLorebookEntry(
        sessionId,
        { kind: "player" },
        entry.id
      );
      if (existing)
        return c.json(errorBody("Lorebook entry already exists"), 409);
      await store.upsertLorebookEntries([entry]);
      scheduleMemoryIngest(c.get("memorySystem"), sessionId);
      return c.json(entry, 201);
    }
  });
});
lorebookRoutes.put("/:id/lorebook/:entryId", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const entryId = c.req.param("entryId");
  const json = await readJsonBody(c);
  if (json instanceof Response) return json;
  const raw = json.body;
  const parsed = entryBodySchema.safeParse({
    ...raw,
    id: entryId
  });
  if (!parsed.success) {
    return c.json(errorBody("Invalid lorebook entry body"), 400);
  }
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId,
    expectedSession: guard.session,
    allowedStatuses: ["active"],
    mutate: async () => {
      const existing = await store.getLorebookEntry(
        sessionId,
        { kind: "player" },
        entryId
      );
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const entry = toLorebookRecord(
        sessionId,
        parsed.data,
        existing?.createdAt ?? now,
        now,
        existing ?? void 0
      );
      await store.upsertLorebookEntries([entry]);
      scheduleMemoryIngest(c.get("memorySystem"), sessionId);
      return c.json(entry);
    }
  });
});
lorebookRoutes.patch("/:id/lorebook/:entryId", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const entryId = c.req.param("entryId");
  const json = await readJsonBody(c);
  if (json instanceof Response) return json;
  const raw = json.body;
  const bodySchema = z.object({ enabled: z.boolean() });
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return c.json(
      errorBody("Invalid body: expected { enabled: boolean }"),
      400
    );
  }
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId,
    expectedSession: guard.session,
    allowedStatuses: ["active"],
    mutate: async () => {
      const existing = await store.getLorebookEntry(
        sessionId,
        { kind: "player" },
        entryId
      );
      if (!existing) return c.json(errorBody("Lorebook entry not found"), 404);
      await store.upsertLorebookEntries([
        {
          ...existing,
          enabled: parsed.data.enabled,
          updatedAt: (/* @__PURE__ */ new Date()).toISOString()
        }
      ]);
      scheduleMemoryIngest(c.get("memorySystem"), sessionId);
      return c.json(okBody({ entryId, enabled: parsed.data.enabled }));
    }
  });
});
lorebookRoutes.delete("/:id/lorebook/:entryId", async (c) => {
  const store = c.get("store");
  const sessionId = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const entryId = c.req.param("entryId");
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId,
    expectedSession: guard.session,
    allowedStatuses: ["active"],
    mutate: async () => {
      const existing = await store.getLorebookEntry(
        sessionId,
        { kind: "player" },
        entryId
      );
      if (!existing) return c.json(errorBody("Lorebook entry not found"), 404);
      await store.deleteLorebookEntry(sessionId, { kind: "player" }, entryId);
      scheduleMemoryIngest(c.get("memorySystem"), sessionId);
      return c.json(okBody());
    }
  });
});
function toLorebookRecord(sessionId, body, createdAt, updatedAt, existing) {
  return {
    id: body.id,
    sessionId,
    owner: { kind: "player" },
    keys: body.keys ?? existing?.keys ?? [],
    content: body.content,
    strategy: body.strategy ?? existing?.strategy ?? "constant",
    position: body.position ?? existing?.position ?? "after_plugin",
    insertionOrder: body.insertionOrder ?? existing?.insertionOrder ?? 500,
    enabled: body.enabled ?? existing?.enabled ?? true,
    ...body.extra !== void 0 ? { extra: body.extra } : existing?.extra !== void 0 ? { extra: existing.extra } : {},
    createdAt,
    updatedAt
  };
}
export {
  lorebookRoutes
};
