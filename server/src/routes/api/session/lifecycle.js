import { runSessionEndHook, runWithHookScope } from "@covel/runtime";
import { backgroundRuntimeLockId } from "../plugin-rpc/runtime-turn.js";
import {
  SESSION_DELETION_END_FIRED_KEY,
  SESSION_DELETION_PENDING_KEY,
  SESSION_DELETION_RETRY_KEY,
  SESSION_DELETION_STARTED_AT_KEY,
  SESSION_LIFECYCLE_PENDING_KEY
} from "./session-guard.js";
const SESSION_LIFECYCLE_LEASE_MS = 10 * 60 * 1e3;
const SESSION_DELETION_LEASE_MS = 10 * 60 * 1e3;
async function backgroundLocksForSession(sessionId, store) {
  const runtimeNames = /* @__PURE__ */ new Set();
  for (const row of await store.listPluginDataByNamespace(
    sessionId,
    "_runtime_jobs"
  )) {
    const value = row.value;
    const active = value?.status === "queued" || value?.status === "claimed" || value?.status === "running" || value?.status === "committing";
    if (active && typeof value.runtimeId === "string") {
      runtimeNames.add(value.runtimeId);
    }
  }
  return [...runtimeNames].map((runtimeId) => backgroundRuntimeLockId(sessionId, runtimeId)).sort();
}
function readSessionLifecyclePending(session) {
  const raw = session.metadata?.[SESSION_LIFECYCLE_PENDING_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const value = raw;
  if (typeof value.opId !== "string" || value.event !== "SessionStart" && value.event !== "SessionEnd" || typeof value.startedAt !== "string") {
    return void 0;
  }
  return {
    opId: value.opId,
    event: value.event,
    startedAt: value.startedAt
  };
}
function lifecycleLeaseIsFresh(pending) {
  const startedAt = Date.parse(pending.startedAt);
  return Number.isFinite(startedAt) && Date.now() - startedAt <= SESSION_LIFECYCLE_LEASE_MS;
}
function withoutLifecyclePending(metadata) {
  const { [SESSION_LIFECYCLE_PENDING_KEY]: _pending, ...rest } = metadata ?? {};
  return { ...rest, [SESSION_LIFECYCLE_PENDING_KEY]: void 0 };
}
function withoutDeletionControl(metadata) {
  const {
    [SESSION_DELETION_PENDING_KEY]: _pending,
    [SESSION_DELETION_STARTED_AT_KEY]: _startedAt,
    [SESSION_DELETION_RETRY_KEY]: _retry,
    [SESSION_DELETION_END_FIRED_KEY]: _endFired,
    ...rest
  } = metadata ?? {};
  return {
    ...rest,
    [SESSION_DELETION_PENDING_KEY]: void 0,
    [SESSION_DELETION_STARTED_AT_KEY]: void 0,
    [SESSION_DELETION_RETRY_KEY]: void 0,
    [SESSION_DELETION_END_FIRED_KEY]: void 0
  };
}
async function fireSessionEnd(pipeline, eventBus, sessionId, scope, reason) {
  try {
    await runWithHookScope(
      scope,
      () => runSessionEndHook(
        { pipeline, sessionId, turnId: "", eventBus },
        { sessionId, reason }
      )
    );
    await eventBus?.flush();
  } catch (error) {
    console.warn(
      "[sessions] SessionEnd hook failed:",
      error instanceof Error ? error.message : String(error)
    );
  }
}
export {
  SESSION_DELETION_LEASE_MS,
  backgroundLocksForSession,
  fireSessionEnd,
  lifecycleLeaseIsFresh,
  readSessionLifecyclePending,
  withoutDeletionControl,
  withoutLifecyclePending
};
