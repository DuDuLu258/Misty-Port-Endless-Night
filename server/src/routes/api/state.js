import { Hono } from "hono";
import { rateLimiter } from "../../middleware/rate-limit.js";
import {
  isPublicPluginDataRecord,
  publicPluginDataValue
} from "./plugin-rpc/runtime-job-public.js";
import {
  publicSessionMetadata,
  resolveSessionParam
} from "./session/session-guard.js";
const stateRoutes = new Hono();
stateRoutes.get("/:id/state", rateLimiter({ max: 120 }), async (c) => {
  const store = c.get("store");
  const id = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const session = guard.session;
  const tables = /* @__PURE__ */ Object.create(null);
  const schemas = await getTableSchemas(store, id);
  await Promise.all(
    schemas.map(async (schema) => {
      const data = await getTableSnapshot(store, id, schema.name);
      tables[schema.name] = { schema, data: { ...data } };
    })
  );
  const sessionData = {
    ...session,
    ...session.metadata ? { metadata: publicSessionMetadata(session.metadata) } : {}
  };
  tables.session = {
    schema: {
      name: "session",
      description: "Session metadata (phase, completed player turns, active plugins, etc.)",
      fields: Object.keys(sessionData).map((name) => ({
        name,
        type: typeOf(sessionData[name])
      }))
    },
    data: sessionData
  };
  {
    const characters = await store.listCharacters(id);
    const sample = characters[0];
    if (sample) {
      const data = /* @__PURE__ */ Object.create(null);
      for (const ch of characters) {
        data[ch.id] = ch;
      }
      tables.characters = {
        schema: {
          name: "characters",
          description: `${characters.length} character(s)`,
          fields: Object.keys(sample).map((name) => ({
            name,
            type: typeOf(sample[name])
          }))
        },
        data
      };
    }
  }
  {
    const pluginRows = await store.listPluginDataSessionScope(id);
    const byTable = /* @__PURE__ */ new Map();
    for (const row of pluginRows) {
      if (!isPublicPluginDataRecord(row)) continue;
      const tableName = `plugin_data/${row.pluginId}:${row.namespace}`;
      let entry = byTable.get(tableName);
      if (!entry) {
        entry = { keys: /* @__PURE__ */ new Set(), data: /* @__PURE__ */ Object.create(null) };
        byTable.set(tableName, entry);
      }
      entry.data[row.key] = publicPluginDataValue(row);
      entry.keys.add(row.key);
    }
    const sortedNames = [...byTable.keys()].sort();
    for (const name of sortedNames) {
      const entry = byTable.get(name);
      tables[name] = {
        schema: {
          name,
          description: `${entry.keys.size} entr${entry.keys.size === 1 ? "y" : "ies"}`,
          fields: [...entry.keys].slice(0, 50).map((key) => ({
            name: key,
            type: typeOf(entry.data[key])
          }))
        },
        data: entry.data
      };
    }
  }
  return c.json({ tables });
});
function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}
stateRoutes.get("/:id/state-patches", async (c) => {
  const store = c.get("store");
  const id = c.req.param("id");
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const schemas = await getTableSchemas(store, id);
  const fieldQueries = [];
  for (const schema of schemas) {
    for (const field of schema.fields) {
      fieldQueries.push(
        getChangeLog(store, id, schema.name, field.name).then(
          (changes) => changes.map((change) => {
            const ts = change.timestamp ?? (/* @__PURE__ */ new Date()).toISOString();
            return {
              id: `${schema.name}.${field.name}@${ts}`,
              summary: `${schema.name}.${field.name} \u2192 ${JSON.stringify(change.value)}`,
              packageName: change.changedBy ?? "unknown",
              data: {
                table: schema.name,
                field: field.name,
                value: change.value,
                reason: change.reason
              },
              createdAt: ts
            };
          })
        )
      );
    }
  }
  const patches = (await Promise.all(fieldQueries)).flat();
  return c.json({ items: patches });
});
async function getTableSchemas(store, sessionId) {
  const records = await store.listStateSchemas(sessionId);
  return records.map((record) => record.schema);
}
async function getTableSnapshot(store, sessionId, tableName) {
  const entries = await store.listStateEntries(sessionId, tableName);
  return Object.fromEntries(
    entries.map((entry) => [entry.fieldName, entry.value])
  );
}
async function getChangeLog(store, sessionId, tableName, fieldName) {
  const changes = await store.listStateChanges(sessionId, tableName, fieldName);
  return changes.filter((change) => change.turnId !== "__init__").map((change) => ({
    value: change.value,
    changedBy: change.changedBy,
    turnId: change.turnId,
    reason: change.reason,
    timestamp: change.createdAt
  }));
}
export {
  stateRoutes
};
