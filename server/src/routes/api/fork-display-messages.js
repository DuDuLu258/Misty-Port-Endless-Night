import { randomUUID } from "node:crypto";
class ForkCursorMissingError extends Error {
}
async function readForkDisplayMessages(store, parentSessionId, snapshot) {
  const boundary = snapshot.payload.displayMessagesBoundary;
  if (boundary === null) return [];
  const messages = await store.listMessages(parentSessionId);
  const ids = new Set(boundary.ids);
  const present = new Set(
    messages.filter((message) => message.createdAt === boundary.createdAt).map((message) => message.id)
  );
  if (boundary.ids.some((id) => !present.has(id)))
    throw new ForkCursorMissingError();
  return messages.filter(
    (message) => message.createdAt < boundary.createdAt || ids.has(message.id)
  );
}
async function copyForkDisplayMessages(store, parentSessionId, childSessionId, snapshot) {
  const messages = await readForkDisplayMessages(
    store,
    parentSessionId,
    snapshot
  );
  const prefix = randomUUID();
  const ids = /* @__PURE__ */ new Map();
  for (const [index, message] of messages.entries()) {
    const id = `${prefix}-${String(index).padStart(12, "0")}`;
    ids.set(message.id, id);
    await store.addMessage({ ...message, id, sessionId: childSessionId });
  }
  const last = messages.at(-1);
  return {
    messages,
    boundary: last ? {
      createdAt: last.createdAt,
      ids: messages.filter((message) => message.createdAt === last.createdAt).map((message) => ids.get(message.id))
    } : null
  };
}
export {
  ForkCursorMissingError,
  copyForkDisplayMessages
};
