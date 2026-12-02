import { isRecord } from "../lib/is-record.js";
import path from "node:path";
import {
  modelHiddenPaths,
  dimensionValueSchema,
  validateDimensionValue,
  parseWorldDataTarget
} from "@covel/shared";
import { recordLocation, sourceItems } from "./session-import/utils.js";
import { characterBlockRoutes } from "./conventions.js";
import { readWorldDataSource } from "./source-reader.js";
function descendants(node) {
  const found = [node];
  const { value } = node;
  if (Array.isArray(value))
    for (const [index, item] of value.entries())
      found.push(...descendants({ value: item, at: `${node.at}[${index}]` }));
  else if (isRecord(value)) {
    for (const [name, child] of Object.entries(value))
      if (child !== null && typeof child === "object")
        found.push(
          ...descendants({
            value: child,
            at: node.at ? `${node.at}.${name}` : name
          })
        );
  }
  return found;
}
function referringValues(record, referencePath, pointer) {
  let nodes = [{ value: record, at: pointer }];
  for (const segment of referencePath.split(".")) {
    if (segment === "**") {
      nodes = nodes.flatMap(descendants);
      continue;
    }
    const listed = segment.endsWith("[]");
    const name = listed ? segment.slice(0, -2) : segment;
    nodes = nodes.flatMap((node) => {
      if (!isRecord(node.value) || !Object.hasOwn(node.value, name)) return [];
      const holder = node.value;
      const child = holder[name];
      const at = node.at ? `${node.at}.${name}` : name;
      if (!listed) return [{ value: child, holder, at }];
      return Array.isArray(child) ? child.map((item, index) => ({
        value: item,
        holder,
        at: `${at}[${index}]`
      })) : [];
    });
  }
  return nodes.flatMap(
    (node) => node.holder ? [{ value: node.value, holder: node.holder, pointer: node.at }] : []
  );
}
function referencesOf(catalogue, contract) {
  const found = [];
  for (const [pluginId, entry] of catalogue.getAll()) {
    if (entry.status === "error") continue;
    for (const declaration of Object.values(
      entry.packageManifest?.plugin?.contributes?.data ?? {}
    )) {
      if (!declaration.accepts?.includes(contract)) continue;
      for (const reference of declaration.authoring?.references ?? [])
        found.push({ pluginId, reference });
    }
  }
  return found;
}
function siblingPointer(pointer, field) {
  return pointer.replace(/[^.[\]]+(?:\[\d+\])?$/, field);
}
function checkAttributeReference(item, pluginId, reference, attributes) {
  if (typeof item.value !== "string") return [];
  const id = item.value;
  const fitting = attributes.filter((attribute2) => !reference.type || attribute2.type === reference.type).map((attribute2) => attribute2.id);
  const kind = reference.type ? `${reference.type} attribute` : "attribute";
  const choose = fitting.length > 0 ? `Use the \`id\` of a ${kind} of \`characterSchema.attributes\` in world.yaml: ${fitting.join(", ")}.` : `Add a ${kind} with this \`id\` to \`characterSchema.attributes\` in world.yaml.`;
  const attribute = attributes.find((candidate) => candidate.id === id);
  if (!attribute)
    return [
      {
        pointer: item.pointer,
        message: `"${id}" is not an attribute of this world's characterSchema; plugin "${pluginId}" fails on it when a session starts`,
        hint: choose
      }
    ];
  if (reference.type && attribute.type !== reference.type)
    return [
      {
        pointer: item.pointer,
        message: `attribute "${id}" has type ${attribute.type}, and plugin "${pluginId}" needs a ${kind} here; it fails on it when a session starts`,
        hint: choose
      }
    ];
  const findings = [];
  for (const field of reference.within ?? []) {
    const value = item.holder[field];
    if (typeof value !== "number") continue;
    const below = attribute.min !== void 0 && value < attribute.min;
    const above = attribute.max !== void 0 && value > attribute.max;
    if (!below && !above) continue;
    findings.push({
      pointer: siblingPointer(item.pointer, field),
      message: `\`${field}: ${value}\` is ${below ? `below the \`min\` (${attribute.min})` : `above the \`max\` (${attribute.max})`} of attribute "${id}"; plugin "${pluginId}" fails on it when a session starts`,
      hint: `Keep \`${field}\` inside the \`min\` and \`max\` that world.yaml gives "${id}", or change that range.`
    });
  }
  return findings;
}
function typesOf(schema) {
  return schema.type === void 0 ? [] : typeof schema.type === "string" ? [schema.type] : schema.type;
}
function dimensionSchemaAt(schema, segments) {
  let node = schema;
  const walked = [];
  for (const segment of segments) {
    if (!node) return {};
    const at = walked.length ? walked.join(".") : "the value";
    const types = typesOf(node);
    const list = types.includes("array");
    const object = types.includes("object");
    if (!types.length || list && object) return {};
    if (list) {
      if (!/^\d+$/.test(segment))
        return {
          unreachable: { at, reason: `${at} is a list, read by index` }
        };
      node = node.items;
    } else if (object) {
      if (node.properties && Object.hasOwn(node.properties, segment))
        node = node.properties[segment];
      else if (node.additionalProperties === false)
        return {
          unreachable: {
            at,
            reason: `${at} has no \`${segment}\`${node.properties ? `; it has ${Object.keys(node.properties).join(", ")}` : ""}`
          }
        };
      else
        node = typeof node.additionalProperties === "object" ? node.additionalProperties : void 0;
    } else if (types.length) {
      return {
        unreachable: {
          at,
          reason: `${at} is of type ${types.join(" or ")} and has no fields`
        }
      };
    } else return {};
    walked.push(segment);
  }
  return { schema: node };
}
function checkDimensionReference(item, pluginId, reference, dimensions) {
  if (typeof item.value !== "string") return [];
  const id = item.value;
  const declared = Object.keys(dimensions);
  const dimension = Object.hasOwn(dimensions, id) ? dimensions[id] : void 0;
  if (!dimension)
    return [
      {
        pointer: item.pointer,
        message: `"${id}" is not a dimension this world declares; plugin "${pluginId}" finds nothing under that name in a session`,
        hint: declared.length ? `Use the ID of a dimension the world declares: ${declared.join(", ")}.` : "Declare the dimension in data/dimensions.yaml or under `dimensions` in world.yaml."
      }
    ];
  const findings = [];
  let valueSchema = dimension.schema;
  for (const field of reference.within ?? []) {
    const value = item.holder[field];
    const segments = typeof value === "string" ? value.split(".").filter((segment) => segment !== "") : Array.isArray(value) && value.every(
      (segment) => typeof segment === "string" || typeof segment === "number"
    ) ? value.map(String) : void 0;
    if (value === void 0) continue;
    if (!segments) {
      valueSchema = void 0;
      continue;
    }
    const resolved = dimensionSchemaAt(dimension.schema, segments);
    valueSchema = resolved.schema;
    const unreachable = resolved.unreachable;
    if (!unreachable) continue;
    findings.push({
      pointer: siblingPointer(item.pointer, field),
      message: `\`${field}: ${segments.join(".")}\` is not a place in dimension "${id}": ${unreachable.reason}; plugin "${pluginId}" never finds a value there`,
      hint: `Use a path that the \`schema\` of "${id}" allows.`
    });
  }
  if (valueSchema && dimensionValueSchema.safeParse(valueSchema).success) {
    for (const valuePath of reference.values ?? []) {
      for (const candidate of referringValues(item.holder, valuePath, "")) {
        for (const issue of validateDimensionValue(
          valueSchema,
          candidate.value,
          { localized: "resolved" }
        )) {
          const nested = issue.path.map(
            (part) => typeof part === "number" ? `[${part}]` : `.${part}`
          ).join("");
          findings.push({
            pointer: siblingPointer(item.pointer, candidate.pointer) + nested,
            message: `candidate value for dimension "${id}" is invalid: ${issue.message}; plugin "${pluginId}" compares against this schema`,
            hint: `Use a value allowed by the referenced dimension's schema.`
          });
        }
      }
    }
  }
  return findings;
}
function checkRecordDimensionReferences(options) {
  if (Object.keys(options.dimensions).length === 0) return [];
  return referencesOf(options.catalogue, options.contract).flatMap(
    ({ pluginId, reference }) => {
      if (reference.to !== "world-dimension" || options.pluginIds && !options.pluginIds.includes(pluginId))
        return [];
      return referringValues(
        options.record,
        reference.path,
        options.pointer
      ).flatMap(
        (item) => checkDimensionReference(item, pluginId, reference, options.dimensions)
      );
    }
  );
}
const HIDDEN_FIELD_TEXT = {
  time: (label, field) => ({
    message: `${label}: \`${field}\` is named like the time a row was written and holds an ISO time, so no model reads it`,
    hint: "If it is a date of the story, rename the field (`date`, `diedOn`) or write the value in another form than an ISO time. Otherwise remove it."
  }),
  uuid: (label, field) => ({
    message: `${label}: \`${field}\` holds a UUID, which reads as the ID of a stored row, so no model reads it`,
    hint: "Give it an ID a person can read, in lower-case words and hyphens (`npc-lin-yao`). A model matches records by such an ID or by name."
  })
};
async function checkWorldRecords(options) {
  const diagnostics = [];
  for (const source of options.sources) {
    const { kind } = source.descriptor;
    if (source.inlineValue !== void 0 || kind !== "json" && kind !== "yaml")
      continue;
    const main = await readWorldDataSource(source);
    if (!main.path || main.value === void 0) continue;
    const file = path.relative(options.worldDir, main.path);
    const target = parseWorldDataTarget(source.descriptor.to);
    const references = target?.kind === "contract-data" ? referencesOf(options.catalogue, target.contract) : [];
    const blocks = target?.kind === "characters" ? characterBlockRoutes(options.catalogue).routes.map((route) => ({
      field: route.field,
      references: referencesOf(options.catalogue, route.contract)
    })) : [];
    const listed = Array.isArray(main.value);
    for (const [index, record] of sourceItems(main.value).entries()) {
      const location = recordLocation(source, record, index, listed);
      const at = location.pointer ?? "";
      const units = [
        { value: record, at, references },
        ...blocks.flatMap(
          (block) => isRecord(record) && record[block.field] !== void 0 ? [
            {
              value: record[block.field],
              at: at ? `${at}.${block.field}` : block.field,
              references: block.references
            }
          ] : []
        )
      ];
      for (const unit of units)
        for (const { pluginId, reference } of unit.references) {
          const { attributes, dimensions } = options;
          const check = reference.to === "world-dimension" ? dimensions && ((item) => checkDimensionReference(
            item,
            pluginId,
            reference,
            dimensions
          )) : attributes && ((item) => checkAttributeReference(
            item,
            pluginId,
            reference,
            attributes
          ));
          if (!check) continue;
          const code = reference.to === "world-dimension" ? "dimension-reference" : "attribute-reference";
          for (const item of referringValues(
            unit.value,
            reference.path,
            unit.at
          ))
            for (const finding of check(item))
              diagnostics.push({
                level: "error",
                code,
                file,
                sourceId: source.id,
                ...finding
              });
        }
      for (const { path: hidden, reason } of modelHiddenPaths(record)) {
        const field = hidden.slice(hidden.lastIndexOf(".") + 1);
        diagnostics.push({
          level: "warning",
          code: "model-hidden-field",
          file,
          sourceId: source.id,
          pointer: at && !hidden.startsWith("[") ? `${at}.${hidden}` : at + hidden,
          ...HIDDEN_FIELD_TEXT[reason](location.label, field)
        });
      }
    }
  }
  return diagnostics;
}
export {
  checkRecordDimensionReferences,
  checkWorldRecords
};
