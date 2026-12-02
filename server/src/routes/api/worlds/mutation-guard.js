import { errorBody } from "../../../api-error.js";
import {
  isWorldDeleting,
  worldOperationLockId
} from "../../../world-lifecycle.js";
async function withWritableWorld(c, worldId, mutate) {
  return c.get("sessionLock").withLock(worldOperationLockId(worldId), async () => {
    const world = await c.get("store").getWorld(worldId);
    if (!world) {
      return c.json(
        errorBody("World not found", { code: "world_not_found" }),
        404
      );
    }
    if (isWorldDeleting(world)) {
      return c.json(
        errorBody("World deletion is in progress; retry deletion", {
          code: "world_deleting"
        }),
        409
      );
    }
    return mutate(world);
  });
}
export {
  withWritableWorld
};
