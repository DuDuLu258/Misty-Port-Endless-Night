import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  worldDataDescriptorOverrideSchema,
  worldDataDescriptorSchema,
  worldDataSourceDescriptorSchema
} from "@covel/shared";
import {
  conventionalDescriptor,
  sourceRank
} from "./conventions.js";
import { resolveContainedPath } from "./safe-path.js";
import { orderSources } from "./source-order.js";
import { fileExists } from "./session-import/utils.js";
async function readDescriptorFile(root, relativePath, options) {
  const diagnostics = [];
  const fullPath = await resolveContainedPath(root, relativePath, {
    rejectSymlinks: true
  });
  if (!fullPath) {
    return {
      diagnostics: [
        {
          level: "error",
          path: relativePath,
          message: `world data descriptor path is invalid or escapes root: ${relativePath}`
        }
      ]
    };
  }
  try {
    const raw = parseYaml(await readFile(fullPath, "utf-8"));
    const schema = options?.override ? worldDataDescriptorOverrideSchema : worldDataDescriptorSchema;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const key of Object.keys(raw))
        if (!Object.hasOwn(schema.shape, key))
          diagnostics.push({
            level: "warning",
            path: relativePath,
            pointer: key,
            message: `unknown field "${key}" is ignored`,
            hint: "Remove the field or correct its name."
          });
    }
    const validation = schema.strip().safeParse(raw);
    if (!validation.success) {
      for (const issue of validation.error.issues) {
        diagnostics.push({
          level: "error",
          path: relativePath,
          sourceId: issue.path[0] === "sources" && typeof issue.path[1] === "string" ? issue.path[1] : void 0,
          pointer: issue.path.join(".") || void 0,
          message: `${issue.path.join(".") || "<root>"}: ${issue.message}`
        });
      }
      return { path: fullPath, diagnostics };
    }
    return {
      descriptor: validation.data,
      path: fullPath,
      diagnostics
    };
  } catch (err) {
    return {
      path: fullPath,
      diagnostics: [
        {
          level: "error",
          path: relativePath,
          message: `failed to read world data descriptor: ${err instanceof Error ? err.message : String(err)}`
        }
      ]
    };
  }
}
function defaultSourceSchema(to) {
  if (to === "world:metadata.dimensions") return "covel://world/dimensions";
  const contract = /^contract:([^+]+)/.exec(to)?.[1];
  return contract ? `contract:${contract}` : void 0;
}
function withDefaultSchema(source) {
  if (source.descriptor.schema) return source;
  const schema = defaultSourceSchema(source.descriptor.to);
  return schema ? {
    ...source,
    descriptor: { ...source.descriptor, schema },
    schemaImplicit: true
  } : source;
}
function samePath(left, right) {
  const normal = (value) => value.split("/").filter((segment) => segment !== "" && segment !== ".").join("/");
  return normal(left) === normal(right);
}
function issuesOf(error) {
  return error.issues.map(
    (issue) => `${issue.path.map(String).join(".") || "<root>"}: ${issue.message}`
  ).join("; ");
}
function applyDescriptor(conventional, written, descriptorPath, scoped) {
  const diagnostics = [];
  const sources = Object.entries(
    conventional?.sources ?? {}
  );
  const changed = /* @__PURE__ */ new Set();
  for (const [id, entry] of Object.entries(written?.sources ?? {})) {
    const index = sources.findIndex(
      ([, source2]) => samePath(source2.path, entry.path)
    );
    const existing = index >= 0 ? sources[index] : void 0;
    if (existing && changed.has(index)) {
      diagnostics.push({
        level: "error",
        sourceId: id,
        path: descriptorPath,
        message: `source "${id}" names ${entry.path}, which another entry of the descriptor already changes`,
        hint: "Keep one entry for each path."
      });
      continue;
    }
    if (!existing && (entry.kind === void 0 || entry.to === void 0)) {
      diagnostics.push({
        level: scoped ? "info" : "warning",
        sourceId: id,
        path: descriptorPath,
        message: `source "${id}" changes ${entry.path}, which no plugin reads by convention here; the entry changes nothing`,
        hint: "Correct `path`, or write `kind` and `to` to add the file as a source of its own."
      });
      continue;
    }
    const merged = worldDataSourceDescriptorSchema.safeParse({
      ...existing?.[1],
      ...entry
    });
    if (!merged.success) {
      diagnostics.push({
        level: "error",
        sourceId: id,
        path: descriptorPath,
        pointer: `sources.${id}`,
        message: `sources.${id}: ${issuesOf(merged.error)}`
      });
      continue;
    }
    const source = merged.data;
    if (existing) {
      sources[index] = [id, source];
      changed.add(index);
    } else sources.push([id, source]);
  }
  const seen = /* @__PURE__ */ new Set();
  const unique = sources.filter(([id]) => {
    if (!seen.has(id)) {
      seen.add(id);
      return true;
    }
    diagnostics.push({
      level: "error",
      sourceId: id,
      path: descriptorPath,
      message: `source ID "${id}" is also the ID of a conventional source; give the entry another ID`
    });
    return false;
  });
  return {
    sources: unique.map((source, order) => ({ source, order })).sort(
      (a, b) => sourceRank(a.source[1]) - sourceRank(b.source[1]) || a.order - b.order
    ).map(({ source }) => source),
    diagnostics
  };
}
async function descriptorSourcePaths(worldRoot, worldDataPath) {
  if (!worldDataPath) return [];
  const read = await readDescriptorFile(worldRoot, worldDataPath);
  return Object.values(read.descriptor?.sources ?? {}).filter((entry) => entry.kind !== void 0 && entry.to !== void 0).map((entry) => entry.path);
}
async function loadWorldDataDescriptor(options) {
  const diagnostics = [];
  const written = options.worldDataPath ? await readDescriptorFile(options.worldRoot, options.worldDataPath) : void 0;
  diagnostics.push(...written?.diagnostics ?? []);
  const applied = applyDescriptor(
    await conventionalDescriptor(options.worldRoot, options.conventions),
    written?.descriptor,
    options.worldDataPath,
    options.conventions !== void 0
  );
  diagnostics.push(...applied.diagnostics);
  const merged = /* @__PURE__ */ new Map();
  let order = 0;
  for (const [id, descriptor] of applied.sources) {
    const origin = {
      descriptorRoot: options.worldRoot,
      origin: "world"
    };
    merged.set(id, {
      id,
      descriptor,
      order: order++,
      origin: "world",
      overridden: false,
      pathOrigin: origin,
      ...descriptor.schema ? { schemaOrigin: origin } : {}
    });
  }
  const overrideRoot = options.covelHome ? path.join(options.covelHome, "world-overrides", options.worldId) : void 0;
  if (overrideRoot && await fileExists(path.join(overrideRoot, "world.data.override.yaml"))) {
    const override = await readDescriptorFile(
      overrideRoot,
      "world.data.override.yaml",
      {
        override: true
      }
    );
    diagnostics.push(...override.diagnostics);
    if (override.descriptor) {
      for (const [id, patch] of Object.entries(override.descriptor.sources)) {
        const existing = merged.get(id);
        const candidateDescriptor = {
          ...existing?.descriptor,
          ...patch
        };
        const validation = worldDataSourceDescriptorSchema.safeParse(candidateDescriptor);
        if (!validation.success) {
          diagnostics.push({
            level: "error",
            sourceId: id,
            path: "world.data.override.yaml",
            message: validation.error.issues.map(
              (issue) => `  - ${issue.path.join(".") || "<root>"}: ${issue.message}`
            ).join("\n")
          });
          continue;
        }
        const nextDescriptor = validation.data;
        const pathOrigin = patch.path ? { descriptorRoot: overrideRoot, origin: "override" } : existing?.pathOrigin ?? {
          descriptorRoot: options.worldRoot,
          origin: "world"
        };
        const schemaOrigin = patch.schema ? { descriptorRoot: overrideRoot, origin: "override" } : existing?.schemaOrigin;
        merged.set(id, {
          id,
          descriptor: nextDescriptor,
          order: existing?.order ?? order++,
          origin: existing ? existing.origin : "override",
          overridden: true,
          pathOrigin,
          ...schemaOrigin ? { schemaOrigin } : {}
        });
      }
    }
  }
  const enabled = [...merged.values()].filter((source) => source.descriptor.enabled !== false).map(withDefaultSchema);
  const ordered = orderSources(enabled);
  return {
    sources: ordered.sources,
    diagnostics: [...diagnostics, ...ordered.diagnostics]
  };
}
export {
  descriptorSourcePaths,
  loadWorldDataDescriptor
};
