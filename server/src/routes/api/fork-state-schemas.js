import { randomUUID } from "node:crypto";
class ForkStateSchemaMissingError extends Error {
}
async function copyForkStateSchemas(store, snapshot, childSessionId, now) {
  const schemas = snapshot.payload.stateSchemas;
  const tables = new Set(schemas.map((schema) => schema.tableName));
  if (snapshot.payload.stateEntries.some((entry) => !tables.has(entry.tableName))) {
    throw new ForkStateSchemaMissingError();
  }
  const childSchemas = schemas.map((schema) => ({
    ...schema,
    id: randomUUID(),
    sessionId: childSessionId,
    createdAt: now
  }));
  for (const schema of childSchemas) await store.saveStateSchema(schema);
  return childSchemas;
}
export {
  ForkStateSchemaMissingError,
  copyForkStateSchemas
};
