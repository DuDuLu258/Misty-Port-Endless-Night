import { z } from "zod";
const WORLD_DELETION_KEY = "worldDeletion";
const WORLD_DELETION_LEASE_MS = 10 * 60 * 1e3;
const deletionSchema = z.object({
  nonce: z.string().min(1),
  startedAt: z.iso.datetime(),
  retryable: z.boolean().optional()
});
function worldOperationLockId(worldId) {
  return `world:${worldId}`;
}
function isWorldDeleting(world) {
  return world.metadata?.[WORLD_DELETION_KEY] !== void 0;
}
function readWorldDeletion(world) {
  const parsed = deletionSchema.safeParse(world.metadata?.[WORLD_DELETION_KEY]);
  return parsed.success ? parsed.data : void 0;
}
function withoutWorldDeletion(metadata) {
  const { [WORLD_DELETION_KEY]: _deletion, ...rest } = metadata ?? {};
  return rest;
}
export {
  WORLD_DELETION_KEY,
  WORLD_DELETION_LEASE_MS,
  isWorldDeleting,
  readWorldDeletion,
  withoutWorldDeletion,
  worldOperationLockId
};
