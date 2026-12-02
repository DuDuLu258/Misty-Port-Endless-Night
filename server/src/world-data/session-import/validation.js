import { isRecord } from "../../lib/is-record.js";
import {
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  MAX_PLUGIN_DATA_VALUE_BYTES,
  pluginDataSizeBytes
} from "@covel/shared";
import { z } from "zod";
import {
  pluginSchemaUriForTarget,
  resolvePluginSchema,
  validateWorldDataSchemaValue
} from "../schema-registry.js";
import { recordLocation } from "./utils.js";
function getPreflightPluginEntry(deps, pluginId) {
  return deps?.registry?.get(pluginId);
}
function preflightPluginTarget(target, source, deps) {
  const diagnostics = [];
  if (target.namespace === DIMENSION_DATA_NAMESPACE || target.namespace === DIMENSION_SETTLEMENT_NAMESPACE)
    return [
      {
        level: "error",
        sourceId: source.id,
        message: "Protected dimension data must be authored through world:metadata.dimensions, not plugin-data targets"
      }
    ];
  const entry = getPreflightPluginEntry(deps, target.pluginId);
  if (deps?.registry) {
    if (!entry) {
      diagnostics.push({
        level: "error",
        sourceId: source.id,
        message: `worldData target plugin "${target.pluginId}" is not registered`
      });
    } else {
      const schema = entry.dataSchemas?.[target.namespace];
      if (!schema) {
        diagnostics.push({
          level: "error",
          sourceId: source.id,
          message: `worldData target plugin "${target.pluginId}" has no dataSchemas declaration for namespace "${target.namespace}"`
        });
      } else if (schema.acceptsWorldData !== true) {
        diagnostics.push({
          level: "error",
          sourceId: source.id,
          message: `worldData target plugin "${target.pluginId}" namespace "${target.namespace}" does not accept world data`
        });
      }
    }
  }
  return diagnostics;
}
async function validatePluginDataValue(options) {
  const bytes = pluginDataSizeBytes(options.value);
  if (bytes > MAX_PLUGIN_DATA_VALUE_BYTES) {
    const where = options.record ? `${options.record.label} of source "${options.source.id}"` : `worldData source "${options.source.id}" value`;
    return {
      level: "error",
      sourceId: options.source.id,
      message: `${where} is ${bytes} bytes, over the ${MAX_PLUGIN_DATA_VALUE_BYTES}-byte limit for one plugin-data value (plugin "${options.target.pluginId}" namespace "${options.target.namespace}")`,
      hint: "Split the record into several records, or drop what no turn reads."
    };
  }
  const schema = options.schema?.kind === "plugin" && options.schema.pluginId === options.target.pluginId && options.schema.namespace === options.target.namespace ? options.schema : await resolvePluginSchema(
    pluginSchemaUriForTarget(options.target),
    options.target.pluginId,
    options.target.namespace,
    options.deps
  );
  if (!schema || "level" in schema) return schema;
  const receiver = `plugin "${options.target.pluginId}" namespace "${options.target.namespace}"`;
  return validateWorldDataSchemaValue({
    schema,
    source: options.source,
    value: options.value,
    label: options.record ? `${options.record.label} of source "${options.source.id}", for ${receiver},` : `worldData value for ${receiver}`,
    at: options.record
  });
}
function validatesEachRecord(source, value) {
  return Boolean(source.descriptor.key) && Array.isArray(value) && source.descriptor.schema !== "covel://world/dimensions";
}
function validateSourceSchemaValues(options) {
  if (!options.schema) return [];
  if (options.schema.kind === "plugin" && options.target?.kind === "plugin-data" && options.schema.pluginId === options.target.pluginId && options.schema.namespace === options.target.namespace) {
    return [];
  }
  if (options.source.descriptor.kind === "media") return [];
  const listed = validatesEachRecord(options.source, options.value);
  const diagnostics = [];
  for (const [index, value] of (listed ? options.value : [options.value]).entries()) {
    const record = recordLocation(options.source, value, index, listed);
    const validation = validateWorldDataSchemaValue({
      schema: options.schema,
      source: options.source,
      value,
      label: listed ? `${record.label} of source "${options.source.id}"` : `worldData source "${options.source.id}" value`,
      at: record
    });
    if (validation) diagnostics.push(validation);
  }
  return diagnostics;
}
function lorebookPosition(value) {
  if (typeof value.position === "string") return value.position;
  const coordinate = value.coordinate;
  if (isRecord(coordinate) && typeof coordinate.position === "string") {
    return coordinate.position;
  }
  return "after_plugin";
}
function lorebookStrategy(value) {
  if (value.strategy === "selective") return "selective";
  if (value.kind === "triggered") return "selective";
  return "constant";
}
const lorebookPositionSchema = z.enum([
  "before_plugin",
  "after_plugin",
  "at_depth"
]);
const insertionOrderSchema = z.number().finite();
const lorebookRecordSchema = z.looseObject({
  content: z.string().refine((text) => text.trim().length > 0, "must not be empty"),
  title: z.string().optional(),
  strategy: z.enum(["constant", "selective"]).optional(),
  kind: z.enum(["constant", "triggered"]).optional(),
  keys: z.array(z.string()).optional(),
  position: lorebookPositionSchema.optional(),
  coordinate: z.looseObject({ position: lorebookPositionSchema.optional() }).optional(),
  insertionOrder: insertionOrderSchema.optional(),
  enabled: z.boolean().optional(),
  extra: z.looseObject({ scanDepth: z.number().int().min(0).max(20).optional() }).optional()
});
const LOREBOOK_RECORD_FIELDS = [
  ...Object.keys(lorebookRecordSchema.shape),
  "extra"
];
function quoted(fields) {
  return fields.map((field) => `\`${field}\``).join(", ");
}
function issueLines(error) {
  return error.issues.map(
    (issue) => `\`${issue.path.join(".") || "(record)"}\`: ${issue.message}`
  );
}
function selectiveWithoutKey(value) {
  return lorebookStrategy(value) === "selective" && !(Array.isArray(value.keys) && value.keys.some((key) => typeof key === "string" && key.trim().length > 0));
}
const SELECTIVE_WITHOUT_KEY = "it is selective (`strategy: selective` or `kind: triggered`) and has no key, so it would never be injected";
const SELECTIVE_HINT = "Give the entry `keys` with at least one word that a player message can hold, or make it `strategy: constant` to inject it every turn.";
function checkLorebookRecord(value, keyField) {
  if (typeof value === "string")
    return value.trim().length > 0 ? { errors: [], warnings: [] } : { errors: ["its text is empty"], warnings: [] };
  if (!isRecord(value))
    return {
      errors: ["it must be a mapping with `content`"],
      warnings: [],
      hint: "Write each entry as `- id: <name>` followed by `content: <text>`."
    };
  const unread = Object.keys(value).filter(
    (field) => field !== keyField && !LOREBOOK_RECORD_FIELDS.includes(field)
  );
  const parsed = lorebookRecordSchema.safeParse(value);
  const errors = parsed.success ? [] : issueLines(parsed.error);
  if (selectiveWithoutKey(value)) errors.push(SELECTIVE_WITHOUT_KEY);
  if (errors.length === 0)
    return unread.length === 0 ? { errors, warnings: [] } : {
      errors,
      warnings: [
        `${quoted(unread)} ${unread.length === 1 ? "is not a lorebook field and is" : "are not lorebook fields and are"} not imported`
      ],
      hint: `A lorebook record has ${quoted(LOREBOOK_RECORD_FIELDS)}. Put other values under \`extra\`.`
    };
  let hint = "A lorebook record has `content` (text), and may have `strategy` (constant or selective), `keys` (a list of words), `position` (before_plugin, after_plugin or at_depth), `insertionOrder` (a finite number) and `enabled` (true or false).";
  if (typeof value.content !== "string" && unread.length > 0)
    hint = `The text of an entry is in \`content\`. This record has ${quoted(unread)}, which the importer does not read.`;
  else if (parsed.success) hint = SELECTIVE_HINT;
  return { errors, warnings: [], hint };
}
function checkProjectedLorebookRecord(value) {
  if (!isRecord(value)) return { errors: [], warnings: [] };
  const errors = [];
  let hint;
  if (typeof value.insertionOrder === "number" && !insertionOrderSchema.safeParse(value.insertionOrder).success) {
    errors.push(
      `\`insertionOrder\` is ${value.insertionOrder}; the lorebook needs a finite number`
    );
    hint = "Write `insertionOrder` as a finite number: entries are injected in ascending order of it.";
  }
  if (selectiveWithoutKey(value)) {
    errors.push(SELECTIVE_WITHOUT_KEY);
    hint ??= SELECTIVE_HINT;
  }
  return { errors, warnings: [], ...hint ? { hint } : {} };
}
export {
  checkLorebookRecord,
  checkProjectedLorebookRecord,
  lorebookPosition,
  lorebookStrategy,
  preflightPluginTarget,
  validatePluginDataValue,
  validateSourceSchemaValues
};
