import { reconcileSeededWorlds, seedWorlds } from "./world-seed-loader.js";
async function seedAndReconcileWorlds(store, worldsDirs, sessionLock) {
  const liveWorldIds = /* @__PURE__ */ new Set();
  const claimedWorldIds = /* @__PURE__ */ new Set();
  const existingIds = (await store.listWorlds()).map((world) => world.id);
  let complete = true;
  for (const dir of [...worldsDirs].reverse()) {
    try {
      const result = await seedWorlds(store, dir, sessionLock, claimedWorldIds);
      for (const id of result.worldIds) {
        liveWorldIds.add(id);
        claimedWorldIds.add(id);
      }
      if (!result.complete) {
        complete = false;
        for (const id of existingIds) claimedWorldIds.add(id);
      }
    } catch (error) {
      complete = false;
      for (const id of existingIds) claimedWorldIds.add(id);
      console.warn(`[world-seed] Could not seed worlds from ${dir}:`, error);
    }
  }
  if (!complete || liveWorldIds.size === 0) {
    console.warn(
      "[world-seed] Incomplete or empty inventory; skipping reconciliation."
    );
    return;
  }
  try {
    const { removed, keptWithSessions } = await reconcileSeededWorlds(
      store,
      liveWorldIds,
      sessionLock
    );
    if (removed.length > 0) {
      console.log(
        `[world-seed] Removed stale DB worlds: ${removed.join(", ")}`
      );
    }
    if (keptWithSessions.length > 0) {
      console.warn(
        `[world-seed] Kept absent worlds with saved sessions: ${keptWithSessions.join(", ")}`
      );
    }
  } catch (error) {
    console.warn("[world-seed] World reconciliation failed:", error);
  }
}
export {
  seedAndReconcileWorlds
};
