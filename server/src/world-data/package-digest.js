import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
const MAX_CACHED_PACKAGES = 256;
const packageDigests = /* @__PURE__ */ new Map();
const compareNames = (a, b) => a < b ? -1 : a > b ? 1 : 0;
async function packageFiles(root) {
  const files = [];
  async function visit(relative) {
    const entries = await readdir(path.join(root, relative), {
      withFileTypes: true
    });
    entries.sort((a, b) => compareNames(a.name, b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === ".DS_Store" || entry.name.startsWith(".covel-"))
        continue;
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const filename = path.join(root, name);
      if (entry.isDirectory()) {
        if (!(await lstat(filename)).isDirectory())
          throw new Error("Package directory changed during digest");
        await visit(name);
      } else if (entry.isFile()) {
        const stat = await lstat(filename);
        if (!stat.isFile())
          throw new Error("Package file changed during digest");
        files.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }
  await visit("");
  return files;
}
async function hashPackageFiles(root, files) {
  const hash = createHash("sha256");
  for (const { name } of files) {
    const file = await open(
      path.join(root, name),
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    try {
      if (!(await file.stat()).isFile())
        throw new Error("Package file changed during digest");
      const content = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false }))
        content.update(chunk);
      hash.update(JSON.stringify([name, content.digest("hex")]));
    } finally {
      await file.close();
    }
  }
  return `sha256:${hash.digest("hex")}`;
}
async function worldPackageDigest(root) {
  let cacheKey = path.resolve(root);
  let cached;
  try {
    if (!(await lstat(root)).isDirectory()) {
      packageDigests.delete(cacheKey);
      return void 0;
    }
    cacheKey = await realpath(root);
    const files = await packageFiles(cacheKey);
    const signature = JSON.stringify(
      [...files].sort((a, b) => compareNames(a.name, b.name)).map(({ name, size, mtimeMs }) => [name, size, mtimeMs])
    );
    cached = packageDigests.get(cacheKey);
    if (cached?.signature !== signature) {
      cached = { signature, digest: hashPackageFiles(cacheKey, files) };
    }
    packageDigests.delete(cacheKey);
    packageDigests.set(cacheKey, cached);
    if (packageDigests.size > MAX_CACHED_PACKAGES) {
      const oldest = packageDigests.keys().next().value;
      if (oldest !== void 0) packageDigests.delete(oldest);
    }
    return await cached.digest;
  } catch (error) {
    if (!cached || packageDigests.get(cacheKey) === cached)
      packageDigests.delete(cacheKey);
    console.warn(`[world-package] Cannot fingerprint ${root}:`, error);
    return void 0;
  }
}
export {
  worldPackageDigest
};
