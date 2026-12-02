import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { githubPluginSourceSchema, pluginInstallIdSchema } from "@covel/shared";
import { resolveUserResourceDirs } from "../../../lib/user-resource-dirs.js";
import { digestEntries } from "./github-source.js";
import {
  httpError,
  INSTALL_RECEIPT_FILE,
  LIMITS
} from "./shared.js";
const packageReceiptSchema = z.object({
  source: githubPluginSourceSchema,
  version: z.string().nullable(),
  installedAt: z.iso.datetime()
}).strict();
const mutations = /* @__PURE__ */ new Set();
async function withPackageMutation(id, action, root = resolveUserResourceDirs().plugins) {
  pluginInstallIdSchema.parse(id);
  const key = path.join(root, id);
  if (mutations.has(key))
    throw httpError(
      409,
      "Another operation is changing this package; try again"
    );
  mutations.add(key);
  try {
    return await action();
  } finally {
    mutations.delete(key);
  }
}
async function readRegularFile(filename, maxBytes = LIMITS.maxUncompressedBytes) {
  const handle = await open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes)
      throw httpError(
        409,
        "Package files contain an unsupported file or exceed the size limit"
      );
    const content = await handle.readFile();
    if (content.length > maxBytes)
      throw httpError(409, "Package file exceeds the size limit");
    return content;
  } finally {
    await handle.close();
  }
}
async function assertPackageDirectory(directory) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw httpError(
      409,
      "Linked or non-directory package paths cannot be updated"
    );
}
async function readReceipt(directory) {
  await assertPackageDirectory(directory);
  return packageReceiptSchema.parse(
    JSON.parse(
      (await readRegularFile(
        path.join(directory, INSTALL_RECEIPT_FILE),
        16 * 1024
      )).toString("utf8")
    )
  );
}
async function readPackageFiles(directory) {
  await assertPackageDirectory(directory);
  const entries = [];
  let bytes = 0;
  let count = 0;
  const visit = async (relative) => {
    for (const entry of await readdir(path.join(directory, relative), {
      withFileTypes: true
    })) {
      if (++count > LIMITS.maxEntries)
        throw httpError(409, "Package contains too many local files");
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (name === INSTALL_RECEIPT_FILE) continue;
      const absolute = path.join(directory, name);
      if (entry.isDirectory()) {
        await assertPackageDirectory(absolute);
        await visit(name);
      } else {
        if (!entry.isFile())
          throw httpError(
            409,
            "Package contains linked or unsupported local files"
          );
        const content = await readRegularFile(
          absolute,
          LIMITS.maxUncompressedBytes - bytes
        );
        bytes += content.length;
        entries.push({ relativePath: name, content });
      }
    }
  };
  await visit("");
  return entries;
}
async function readUnmodifiedPackage(directory, expected) {
  const receipt = await readReceipt(directory);
  if (expected && JSON.stringify(receipt) !== JSON.stringify(expected))
    throw httpError(409, "Installed package changed; check for updates again");
  const entries = await readPackageFiles(directory);
  if (digestEntries(entries) !== receipt.source.digest)
    throw httpError(
      409,
      "Package files were modified locally; back up and resolve local changes before updating"
    );
  return { receipt, entries };
}
export {
  assertPackageDirectory,
  packageReceiptSchema,
  readReceipt,
  readRegularFile,
  readUnmodifiedPackage,
  withPackageMutation
};
