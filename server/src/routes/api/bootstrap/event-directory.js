import { compareText } from "@covel/shared";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  Ajv2020
} from "ajv/dist/2020.js";
import { resolveI18nText } from "@covel/shared";
import { resolveContainedPath } from "../../../world-data/safe-path.js";
function requiredFieldsSummary(raw) {
  const schema = raw;
  const required = schema.required ?? [];
  if (required.length === 0) return "";
  return required.map((name) => {
    const prop = schema.properties?.[name];
    if (prop?.enum) {
      return `${name}: ${prop.enum.map((v) => JSON.stringify(v)).join("|")}`;
    }
    return prop?.type ? `${name}: ${prop.type}` : name;
  }).join(", ");
}
function createEventDirectory(deps) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const schemaCache = /* @__PURE__ */ new WeakMap();
  const warnedConflicts = /* @__PURE__ */ new Set();
  function collectSessionEvents(sessionId) {
    const byTopic = /* @__PURE__ */ new Map();
    for (const manifest of deps.registry.getActivePluginDeclarations(
      sessionId
    )) {
      if (!manifest.events || manifest.events.length === 0) continue;
      const pluginDir = deps.resolvePluginDir(manifest.pluginId);
      for (const decl of manifest.events) {
        const schemaKey = pluginDir ? path.resolve(pluginDir, decl.schema) : `${manifest.pluginId}:${decl.schema}`;
        const existing = byTopic.get(decl.topic);
        if (existing) {
          if (existing.pluginId !== manifest.pluginId && existing.schemaKey !== schemaKey) {
            const warnKey = `${sessionId}:${decl.topic}`;
            if (!warnedConflicts.has(warnKey)) {
              warnedConflicts.add(warnKey);
              console.warn(
                `[event-directory] topic "${decl.topic}" declared with conflicting schemas by "${existing.pluginId}" and "${manifest.pluginId}" \u2014 keeping "${existing.pluginId}"'s declaration`
              );
            }
          }
          continue;
        }
        byTopic.set(decl.topic, {
          pluginId: manifest.pluginId,
          decl,
          pluginDir,
          schemaKey
        });
      }
    }
    return byTopic;
  }
  async function loadSchema(entry) {
    let declarationCache = schemaCache.get(entry.decl);
    if (!declarationCache) {
      declarationCache = /* @__PURE__ */ new Map();
      schemaCache.set(entry.decl, declarationCache);
    }
    const cached = declarationCache.get(entry.schemaKey);
    if (cached) return cached;
    const pending = readSchema(entry);
    declarationCache.set(entry.schemaKey, pending);
    return pending;
  }
  async function readSchema(entry) {
    if (!entry.pluginDir) {
      throw new Error(`plugin "${entry.pluginId}" root path is not resolvable`);
    }
    const absPath = await resolveContainedPath(
      entry.pluginDir,
      entry.decl.schema
    );
    if (!absPath) {
      throw new Error(
        `event schema "${entry.decl.schema}" of plugin "${entry.pluginId}" is missing or escapes the plugin root`
      );
    }
    const raw = JSON.parse(await readFile(absPath, "utf-8"));
    const compiler = new Ajv2020({ allErrors: true, strict: false });
    return { validate: compiler.compile(raw), raw };
  }
  return {
    async prepareDeclarations(manifests, pluginDir) {
      await Promise.allSettled(
        manifests.flatMap(
          (manifest) => (manifest.events ?? []).map(
            (decl) => loadSchema({
              pluginId: manifest.pluginId,
              decl,
              pluginDir,
              schemaKey: pluginDir ? path.resolve(pluginDir, decl.schema) : `${manifest.pluginId}:${decl.schema}`
            })
          )
        )
      );
    },
    // Only advertised topics are emittable via the builtin emit-event tool.
    // advertise:false topics are internal — reachable by a plugin's own
    // function runtime, never surfaced to an agent (keeps the generation gate
    // from being bypassed by a direct emit). Aligned with catalogText's filter.
    async listTopics(sessionId) {
      return [...collectSessionEvents(sessionId).values()].filter((entry) => entry.decl.advertise).map((entry) => entry.decl.topic);
    },
    async validate(sessionId, topic, data) {
      const entry = collectSessionEvents(sessionId).get(topic);
      if (!entry || !entry.decl.advertise)
        return { ok: false, reason: `unknown topic "${topic}"` };
      let loaded;
      try {
        loaded = await loadSchema(entry);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `schema unreadable: ${message}` };
      }
      if (loaded.validate(data)) return { ok: true };
      return { ok: false, reason: ajv.errorsText(loaded.validate.errors) };
    },
    async validateOwn(sessionId, pluginId, topic, data) {
      const manifest = deps.registry.getActivePluginDeclarations(sessionId).find((candidate) => candidate.pluginId === pluginId);
      const decl = manifest?.events?.find((event) => event.topic === topic);
      if (!decl)
        return {
          ok: false,
          code: "not-declared",
          reason: `plugin "${pluginId}" does not declare topic "${topic}"`
        };
      const pluginDir = deps.resolvePluginDir(pluginId);
      let loaded;
      try {
        loaded = await loadSchema({
          pluginId,
          decl,
          pluginDir,
          schemaKey: pluginDir ? path.resolve(pluginDir, decl.schema) : `${pluginId}:${decl.schema}`
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: "invalid",
          reason: `schema unreadable: ${message}`
        };
      }
      if (loaded.validate(data)) return { ok: true };
      return {
        ok: false,
        code: "invalid",
        reason: ajv.errorsText(loaded.validate.errors)
      };
    },
    async catalogText(sessionId, locale) {
      const entries = [...collectSessionEvents(sessionId).values()].filter((entry) => entry.decl.advertise).sort((a, b) => compareText(a.decl.topic, b.decl.topic));
      if (entries.length === 0) return "";
      const lines = [];
      for (const entry of entries) {
        const description = resolveI18nText(entry.decl.description, locale) ?? "";
        let fields = "";
        let payloadSchema = "";
        try {
          const raw = (await loadSchema(entry)).raw;
          fields = requiredFieldsSummary(raw);
          payloadSchema = JSON.stringify(
            typeof raw === "object" && raw !== null ? Object.fromEntries(
              Object.entries(raw).filter(
                ([key]) => !["$schema", "$id", "title", "description"].includes(key)
              )
            ) : raw
          );
        } catch {
          fields = "(schema unavailable)";
        }
        lines.push(
          `- ${entry.decl.topic}: ${description}${fields ? ` (required: ${fields})` : ""}`
        );
        if (payloadSchema) lines.push(`  payload schema: ${payloadSchema}`);
      }
      return lines.join("\n");
    }
  };
}
export {
  createEventDirectory
};
