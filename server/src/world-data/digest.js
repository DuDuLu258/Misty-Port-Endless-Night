import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
function sha256Hex(data) {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}
async function digestFile(path) {
  const bytes = await readFile(path);
  return {
    digest: sha256Hex(bytes),
    size: bytes.byteLength
  };
}
function canonicalJson(value) {
  return JSON.stringify(sortJson(value));
}
function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value === null || typeof value !== "object") return value;
  const object = value;
  return Object.fromEntries(
    Object.keys(object).sort().map((key) => [key, sortJson(object[key])])
  );
}
export {
  canonicalJson,
  digestFile,
  sha256Hex
};
