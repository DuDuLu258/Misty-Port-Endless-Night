import { sessionEventBus } from "./session/session-events.js";
import { Hono } from "hono";
import { z } from "zod";
import { readPluginUserSettings } from "./plugin-user-settings.js";
import { loadSessionHookScope } from "./session/hook-scope.js";
import { createCommitPipeline, runWithHookScope } from "@covel/runtime";
import { errorBody, readJsonBody } from "../../api-error.js";
import { frameworkProposalSource } from "../../lib/framework-source.js";
import { resolveSessionParam } from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
const characterRoutes = new Hono();
const characterBodySchema = z.object({
  id: z.string({ error: "id (string) is required" }).min(1, "id (string) is required").max(160, "id is too long"),
  name: z.string({ error: "name (string) is required" }).min(1, "name (string) is required").max(256, "name is too long"),
  aliases: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
  type: z.string().min(1).max(64).optional(),
  description: z.string().max(65536).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  version: z.number().optional(),
  createdAt: z.string().optional()
});
characterRoutes.get("/:id/characters", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const store = c.get("store");
  const characters = await store.listCharacters(guard.session.id);
  return c.json({ items: characters });
});
characterRoutes.post("/:id/characters", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const store = c.get("store");
  const sessionId = guard.session.id;
  const decodedUserSettings = readPluginUserSettings(c);
  if (!decodedUserSettings.ok) return decodedUserSettings.response;
  const parsed = await readJsonBody(c);
  if (parsed instanceof Response) return parsed;
  const valid = characterBodySchema.safeParse(parsed.body);
  if (!valid.success) {
    const issue = valid.error.issues[0];
    const path = issue?.path.join(".");
    return c.json(
      errorBody(
        path && issue && !issue.message.includes(path) ? `${path}: ${issue.message}` : issue?.message ?? "Invalid character body"
      ),
      400
    );
  }
  const body = valid.data;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const record = {
    id: body.id,
    sessionId,
    name: body.name,
    ...body.aliases?.length ? { aliases: body.aliases } : {},
    type: body.type ?? "npc",
    description: body.description,
    fields: body.fields,
    version: body.version ?? 1,
    createdAt: body.createdAt ?? now,
    updatedAt: now
  };
  const proposal = {
    id: crypto.randomUUID(),
    type: "character.upsert",
    source: frameworkProposalSource("characters"),
    turnId: `api-character-${crypto.randomUUID()}`,
    sessionId,
    payload: {
      id: record.id,
      name: record.name,
      ...record.aliases ? { aliases: record.aliases } : {},
      type: record.type,
      ...record.description !== void 0 ? { description: record.description } : {},
      ...record.fields !== void 0 ? { fields: record.fields } : {},
      version: record.version,
      createdAt: record.createdAt
    },
    timestamp: now
  };
  const eventBus = c.get("eventBus");
  const pipeline = createCommitPipeline(
    store,
    c.get("hookPipeline"),
    eventBus && sessionEventBus(eventBus, guard.session)
  );
  const committed = await withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId,
    expectedSession: guard.session,
    allowedStatuses: ["active"],
    mutate: async (liveSession) => runWithHookScope(
      await loadSessionHookScope({
        store,
        pluginRegistry: c.get("pluginRegistry"),
        session: liveSession,
        userSettings: decodedUserSettings.settings
      }),
      () => pipeline.commit(proposal)
    )
  });
  if (committed instanceof Response) return committed;
  const result = committed;
  if (!result.committed) {
    return c.json(errorBody(result.error ?? "Failed to upsert character"), 400);
  }
  return c.json(record);
});
export {
  characterRoutes
};
