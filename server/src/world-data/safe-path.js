import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
function isInsideRoot(rootRealPath, candidateRealPath) {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel);
}
async function resolveContainedPath(root, relativePath, options) {
  if (path.isAbsolute(relativePath)) return null;
  const rootRealPath = await realpath(root);
  const resolved = path.resolve(rootRealPath, relativePath);
  const lexicalRel = path.relative(rootRealPath, resolved);
  if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
    return null;
  }
  let stat;
  try {
    stat = await lstat(resolved);
  } catch {
    return null;
  }
  if (options?.rejectSymlinks && stat.isSymbolicLink()) return null;
  const realResolved = await realpath(resolved);
  return isInsideRoot(rootRealPath, realResolved) ? realResolved : null;
}
async function explainUnresolvedPath(root, relativePath) {
  if (path.isAbsolute(relativePath)) return "outside";
  const rootRealPath = await realpath(root);
  const resolved = path.resolve(rootRealPath, relativePath);
  const lexicalRel = path.relative(rootRealPath, resolved);
  if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel))
    return "outside";
  try {
    return (await lstat(resolved)).isSymbolicLink() ? "symlink" : "outside";
  } catch {
    return "missing";
  }
}
export {
  explainUnresolvedPath,
  resolveContainedPath
};
