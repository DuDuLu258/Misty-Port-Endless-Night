import { readEnvInt } from "@covel/shared";
import {
  abandonSuspension
} from "./suspension-abandon.js";
function suspensionExpirer(deps) {
  return (suspension, cutoff) => deps.sessionLock.withLock(suspension.sessionId, async () => {
    const live = await deps.store.getSuspension(suspension.id);
    if (!live || live.sessionId !== suspension.sessionId || live.resolvedAt !== void 0 || !(live.createdAt < cutoff))
      return false;
    await abandonSuspension(deps, live);
    return true;
  });
}
function requestSuspensionSweepDeps(c) {
  const store = c.get("store");
  const eventBus = c.get("eventBus");
  const worker = c.get("runtimeJobWorker");
  return {
    store,
    expire: suspensionExpirer({
      store,
      pluginRegistry: c.get("pluginRegistry"),
      sessionLock: c.get("sessionLock"),
      ...eventBus ? { eventBus } : {},
      ...worker ? { worker } : {}
    })
  };
}
const DEFAULT_TTL_MS = 6048e5;
const SWEEP_INTERVAL_MS = 60 * 6e4;
const CLAIM_MAX_AGE_MS = 60 * 6e4;
let lastSweepAt = 0;
function resolveSuspensionTtlMs() {
  return readEnvInt("COVEL_SUSPENSION_TTL_MS", DEFAULT_TTL_MS);
}
async function maybeSweepExpiredSuspensions(deps, opts = {}) {
  const { store } = deps;
  const ttlMs = resolveSuspensionTtlMs();
  const now = opts.now ?? Date.now();
  if (!opts.force && now - lastSweepAt < SWEEP_INTERVAL_MS) return 0;
  lastSweepAt = now;
  try {
    const released = await store.releaseStaleSuspensionClaims(
      new Date(now - (opts.claimMaxAgeMs ?? CLAIM_MAX_AGE_MS)).toISOString()
    );
    if (released > 0) {
      console.warn(
        `[suspension-sweep] released ${released} claim(s) left by an ended resume`
      );
    }
    if (ttlMs <= 0) return 0;
    const cutoff = new Date(now - ttlMs).toISOString();
    let deleted = 0;
    for (const suspension of await store.listExpiredSuspensions(cutoff)) {
      try {
        if (await deps.expire(suspension, cutoff)) deleted += 1;
      } catch (err) {
        console.warn(
          `[suspension-sweep] could not expire suspension ${suspension.id}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    if (deleted > 0) {
      console.warn(
        `[suspension-sweep] expired ${deleted} stale suspension(s) older than ${cutoff}`
      );
    }
    return deleted;
  } catch (err) {
    console.warn(
      "[suspension-sweep] sweep failed:",
      err instanceof Error ? err.message : String(err)
    );
    return 0;
  }
}
function __resetSweepClockForTests() {
  lastSweepAt = 0;
}
export {
  __resetSweepClockForTests,
  maybeSweepExpiredSuspensions,
  requestSuspensionSweepDeps,
  resolveSuspensionTtlMs,
  suspensionExpirer
};
