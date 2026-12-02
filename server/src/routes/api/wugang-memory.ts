import { Hono } from "hono";
import { errorBody, readJsonBody } from "../../api-error.js";
import {
  listWugangCards,
  normalizePassphrase,
  saveWugangCard,
  wugangScope,
} from "../../wugang-memory.js";
import type { SessionRouteEnv } from "./session/route-env.js";
import { resolveSessionParam } from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";

export const wugangMemoryRoutes = new Hono<SessionRouteEnv>();

wugangMemoryRoutes.get("/:id/wugang-memory", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const scope = wugangScope(resolved.session);
  const covelHome = c.get("covelHome");
  if (!scope || !covelHome)
    return c.json(errorBody("Archive not available"), 404);
  return c.json({ cards: listWugangCards(covelHome, scope) });
});

wugangMemoryRoutes.post("/:id/wugang-memory", async (c) => {
  const resolved = await resolveSessionParam(c);
  if (!resolved.ok) return resolved.response;
  const scope = wugangScope(resolved.session);
  const covelHome = c.get("covelHome");
  if (!scope || !covelHome)
    return c.json(errorBody("Archive not available"), 404);

  const parsed = await readJsonBody<Record<string, unknown>>(c);
  if (parsed instanceof Response) return parsed;
  const passphrase = normalizePassphrase(parsed.body.passphrase);
  const turnId = parsed.body.sourceTurnId;
  if (
    !passphrase ||
    typeof turnId !== "string" ||
    !turnId.trim() ||
    turnId.length > 128
  ) {
    return c.json(errorBody("请确认有效的口令与来源回合"), 400);
  }

  const store = c.get("store");
  const session = resolved.session;
  return withLockedSessionMutation({
    c,
    store,
    sessionLock: c.get("sessionLock"),
    sessionId: session.id,
    expectedSession: session,
    allowedStatuses: "any",
    mutate: async () => {
      const turns = await store.queryTurnResults(session.id, {
        turnId,
        origins: ["player"],
        commitStatus: "committed",
        limit: 1,
      });
      if (turns.length === 0) {
        return c.json(errorBody("约定需要已经完成的对话回合"), 422);
      }
      const messages = await store.listTurnMessages(session.id, { turnId });
      const proposed = messages.some(
        (message) =>
          message.role === "user" &&
          normalizePassphrase(
            message.content.trim().match(/^口令\s*[:：]\s*(.+)$/u)?.[1],
          ) === passphrase,
      );
      const accepted = messages.some(
        (message) =>
          message.role === "assistant" &&
          message.sourceType === "runtime" &&
          message.content.normalize("NFC").includes(passphrase) &&
          message.content.includes("船运簿"),
      );
      if (!proposed || !accepted) {
        return c.json(errorBody("该回合中还没有得到沈曼确认的船运簿约定"), 422);
      }
      return c.json({
        card: saveWugangCard(covelHome, scope, session.id, turnId, passphrase),
      });
    },
  });
});
