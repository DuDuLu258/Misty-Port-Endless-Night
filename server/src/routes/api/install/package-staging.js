import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
const INSTALL_STAGING_PREFIX = ".covel-install-";
const UNINSTALL_STAGING_PREFIX = ".covel-uninstall-";
const WORLD_DELETE_STAGING_PREFIX = ".covel-world-delete-";
async function listPackageStaging(root, prefixes) {
  try {
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
    return (await readdir(root, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory() && prefixes.some((prefix) => entry.name.startsWith(prefix))
    ).map((entry) => path.join(root, entry.name));
  } catch (error) {
    if (error.code !== "ENOENT")
      console.warn(`[package-staging] Could not scan ${root}:`, error);
    return [];
  }
}
async function removePackageStaging(directory) {
  await rm(directory, { recursive: true, force: true }).catch((error) => {
    console.warn(`[package-staging] Could not remove ${directory}:`, error);
  });
}
async function stagePackageRemoval(packagePath, prefix = UNINSTALL_STAGING_PREFIX) {
  const directory = await mkdtemp(path.join(path.dirname(packagePath), prefix));
  const stagedPackage = path.join(directory, "package");
  try {
    await rename(packagePath, stagedPackage);
  } catch (error) {
    await removePackageStaging(directory);
    throw error;
  }
  return { directory, stagedPackage };
}
async function discardWorldDeletion(directory) {
  const discarded = path.join(
    path.dirname(directory),
    `${UNINSTALL_STAGING_PREFIX}${randomUUID()}`
  );
  try {
    await rename(directory, discarded);
    await removePackageStaging(discarded);
  } catch (error) {
    console.warn(
      `[package-staging] Could not finish deletion ${directory}:`,
      error
    );
  }
}
async function cleanupPackageStaging(root) {
  for (const directory of await listPackageStaging(root, [
    INSTALL_STAGING_PREFIX,
    UNINSTALL_STAGING_PREFIX
  ]))
    await removePackageStaging(directory);
  for (const directory of await listPackageStaging(
    path.join(root, ".covel-updates"),
    [INSTALL_STAGING_PREFIX]
  ))
    await removePackageStaging(directory);
}
export {
  INSTALL_STAGING_PREFIX,
  WORLD_DELETE_STAGING_PREFIX,
  cleanupPackageStaging,
  discardWorldDeletion,
  listPackageStaging,
  removePackageStaging,
  stagePackageRemoval
};
