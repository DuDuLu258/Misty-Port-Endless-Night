import { isRecord } from "../../../lib/is-record.js";
async function importWorldEmbeddedLorebook(store, sessionId, worldId, now) {
  if (!worldId) return;
  const world = await store.getWorld(worldId);
  const candidates = isRecord(world?.metadata) && Array.isArray(world.metadata.embeddedLorebook) ? world.metadata.embeddedLorebook.slice(0, 128) : [];
  const seen = /* @__PURE__ */ new Set();
  const records = [];
  for (const [index, value] of candidates.entries()) {
    if (!isRecord(value)) continue;
    if (typeof value.id !== "string" || !value.id || seen.has(value.id)) {
      continue;
    }
    if (typeof value.content !== "string" || !value.content) continue;
    seen.add(value.id);
    const keys = Array.isArray(value.keys) ? value.keys.filter((key) => typeof key === "string").slice(0, 32) : [];
    records.push({
      id: value.id,
      sessionId,
      owner: { kind: "world" },
      keys,
      content: value.content,
      strategy: value.strategy === "selective" ? "selective" : "constant",
      position: value.position === "before_plugin" ? "before_plugin" : "after_plugin",
      insertionOrder: typeof value.insertionOrder === "number" ? value.insertionOrder : 100 + index,
      enabled: value.enabled !== false,
      ...value.extra !== void 0 ? { extra: value.extra } : {},
      createdAt: now,
      updatedAt: now
    });
  }
  if (records.length > 0) {
    await store.upsertLorebookEntries(records);
  }
}
export {
  importWorldEmbeddedLorebook
};
