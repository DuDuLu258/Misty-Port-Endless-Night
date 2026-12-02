import { Hono } from "hono";
import { errorBody, readJsonBody } from "../../api-error.js";
import {
  listWugangCards,
  normalizePassphrase,
  saveWugangCard,
  wugangScope
} from "../../wugang-memory.js";
import { resolveSessionParam } from "./session/session-guard.js";
import { withLockedSessionMutation } from "./session/locked-mutation.js";
const wugangMemoryRoutes = new Hono();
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
  const parsed = await readJsonBody(c);
  if (parsed instanceof Response) return parsed;
  const passphrase = normalizePassphrase(parsed.body.passphrase);
  const turnId = parsed.body.sourceTurnId;
  if (!passphrase || typeof turnId !== "string" || !turnId.trim() || turnId.length > 128) {
    return c.json(errorBody("\u8BF7\u786E\u8BA4\u6709\u6548\u7684\u53E3\u4EE4\u4E0E\u6765\u6E90\u56DE\u5408"), 400);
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
        limit: 1
      });
      if (turns.length === 0) {
        return c.json(errorBody("\u7EA6\u5B9A\u9700\u8981\u5DF2\u7ECF\u5B8C\u6210\u7684\u5BF9\u8BDD\u56DE\u5408"), 422);
      }
      const messages = await store.listTurnMessages(session.id, { turnId });
      const proposed = messages.some(
        (message) => message.role === "user" && normalizePassphrase(
          message.content.trim().match(/^口令\s*[:：]\s*(.+)$/u)?.[1]
        ) === passphrase
      );
      const accepted = messages.some(
        (message) => message.role === "assistant" && message.sourceType === "runtime" && message.content.normalize("NFC").includes(passphrase) && message.content.includes("\u8239\u8FD0\u7C3F")
      );
      if (!proposed || !accepted) {
        return c.json(errorBody("\u8BE5\u56DE\u5408\u4E2D\u8FD8\u6CA1\u6709\u5F97\u5230\u6C88\u66FC\u786E\u8BA4\u7684\u8239\u8FD0\u7C3F\u7EA6\u5B9A"), 422);
      }
      return c.json({
        card: saveWugangCard(covelHome, scope, session.id, turnId, passphrase)
      });
    }
  });
});
export {
  wugangMemoryRoutes
};
