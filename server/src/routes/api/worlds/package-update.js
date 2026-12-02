import { worldPackageDigest } from "../../../world-data/package-digest.js";
import { resolveWorldRoot } from "../../../world-data/session-import/utils.js";
import { isPackageWorld } from "./shared.js";
async function withWorldPackageUpdate(world, worldsDirs) {
  const imported = world.metadata?.packageDigest;
  if (!isPackageWorld(world) || typeof imported !== "string") return world;
  try {
    const root = await resolveWorldRoot(world.id, worldsDirs);
    if (!root) return world;
    const current = await worldPackageDigest(root);
    return current === void 0 ? world : { ...world, updateAvailable: current !== imported };
  } catch (error) {
    console.warn(
      `[world-package] Cannot check updates for ${world.id}:`,
      error
    );
    return world;
  }
}
export {
  withWorldPackageUpdate
};
