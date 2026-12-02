import { isRecord } from "../lib/is-record.js";
import { mergeCharacterAliases } from "@covel/shared";
function createdAtInOrder(now, order) {
  const time = Date.parse(now);
  return Number.isFinite(time) ? new Date(time + order).toISOString() : now;
}
function characterRecordFromValue(sessionId, value, now, order = 0) {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : void 0;
  const name = typeof value.name === "string" ? value.name : void 0;
  if (!id || !name) return null;
  const aliases = mergeCharacterAliases(
    name,
    [],
    Array.isArray(value.aliases) ? value.aliases.filter(
      (alias) => typeof alias === "string"
    ) : []
  );
  return {
    // Character keys are per session already; the world's own id is used
    // as is, so prompts carry `npc-mio`, not `<sessionId>-npc-mio`.
    id,
    sessionId,
    name,
    ...aliases.length > 0 ? { aliases } : {},
    type: typeof value.type === "string" ? value.type : "npc",
    ...typeof value.description === "string" ? { description: value.description } : {},
    ...value.fields !== void 0 ? { fields: value.fields } : {},
    version: typeof value.version === "number" ? value.version : 1,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : createdAtInOrder(now, order),
    updatedAt: now
  };
}
export {
  characterRecordFromValue
};
