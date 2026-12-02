import { publicIncarnationTag } from "../session/session-guard.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { turnDigestSchema } from "@covel/shared";
import { SessionNotFoundError } from "@covel/store/session";
import {
  claimNextRuntimeJob,
  getRuntimeJob,
  listRuntimeJobs,
  listAllRuntimeJobs,
  TERMINAL_RUNTIME_JOB_STATUSES,
  pruneTerminalRuntimeJobs,
  recoverExpiredRuntimeJobs,
  renewRuntimeJobLease,
  transitionRuntimeJob
} from "./jobs.js";
import { publicRuntimeJobDiagnostics } from "./runtime-job-public.js";
import {
  SESSION_DELETION_PENDING_KEY,
  SESSION_INCARNATION_KEY
} from "../session/session-guard.js";
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_LEASE_MS = 12e4;
const DRAIN_RETRY_MS = 1e3;
const MAINTENANCE_INTERVAL_MS = 3e4;
const RECONCILE_OVERLAP_MS = 5e3;
function parseStagedRuntimeJobPayload(value) {
  if (!value || typeof value !== "object") return void 0;
  const payload = value;
  const descriptor = payload.descriptor;
  if (payload.schemaVersion !== 1 || typeof payload.expectedSessionIncarnation !== "string" || typeof payload.expectedApprovalScope !== "string" || typeof payload.locale !== "string" || !descriptor || typeof descriptor.jobId !== "string" || typeof descriptor.runtimeId !== "string" || typeof descriptor.pluginId !== "string" || typeof descriptor.sourceTurnId !== "string" || typeof descriptor.sourceExecutionId !== "string" || typeof descriptor.sourceExecutionStartedAt !== "string" || !Array.isArray(descriptor.upstreamResults)) {
    return void 0;
  }
  const digest = turnDigestSchema.safeParse(descriptor.turnDigest);
  if (!digest.success || digest.data.turnId !== descriptor.sourceTurnId)
    return void 0;
  return {
    ...payload,
    descriptor: { ...descriptor, turnDigest: digest.data }
  };
}
async function earliestUnfinishedJobSourceStart(store, sessionId) {
  let earliest;
  for (const job of await listRuntimeJobs(store, { sessionId })) {
    if (TERMINAL_RUNTIME_JOB_STATUSES.has(job.status)) continue;
    const start = parseStagedRuntimeJobPayload(job.payload)?.descriptor.sourceExecutionStartedAt;
    if (start !== void 0 && (earliest === void 0 || start < earliest))
      earliest = start;
  }
  return earliest;
}
function parseActivatedRuntimeJobPayload(value) {
  if (!value || typeof value !== "object") return void 0;
  const payload = value;
  if (payload.schemaVersion !== 1 || payload.activation !== "manual" && payload.activation !== "event" || typeof payload.turnId !== "string" || typeof payload.expectedSessionIncarnation !== "string" || typeof payload.expectedApprovalScope !== "string" || typeof payload.locale !== "string") {
    return void 0;
  }
  if (payload.activation === "event" && (!payload.triggerEvent || typeof payload.triggerEvent.topic !== "string" || !payload.triggerEvent.data || typeof payload.triggerEvent.data !== "object")) {
    return void 0;
  }
  return payload;
}
function runtimeJobIncarnation(value) {
  return (parseStagedRuntimeJobPayload(value) ?? parseActivatedRuntimeJobPayload(value))?.expectedSessionIncarnation;
}
const REPORTED_FAILURES = /* @__PURE__ */ new Set([
  "runtime-reported-failure",
  "follower-not-emitted"
]);
class RuntimeJobNoLongerCurrentError extends Error {
  constructor() {
    super("detached runtime job is no longer current");
    this.name = "RuntimeJobNoLongerCurrentError";
  }
}
class RuntimeJobLeaseLapsedError extends Error {
  constructor() {
    super("runtime job owner stopped renewing its lease");
    this.name = "RuntimeJobLeaseLapsedError";
  }
}
class RuntimeJobExecutionTimedOutError extends Error {
  constructor(maxExecutionMs) {
    super(`detached runtime job exceeded ${maxExecutionMs}ms execution limit`);
    this.maxExecutionMs = maxExecutionMs;
    this.name = "RuntimeJobExecutionTimedOutError";
  }
  maxExecutionMs;
}
class RuntimeJobWorkerClosedError extends Error {
  constructor() {
    super("runtime job worker is shutting down");
    this.name = "RuntimeJobWorkerClosedError";
  }
}
function publicState(status) {
  switch (status) {
    case "queued":
      return "queued";
    case "claimed":
    case "running":
      return "running";
    case "committing":
      return "progress";
    case "succeeded":
      return "succeeded";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "timed_out":
    case "stale":
    case "orphaned":
      return "failed";
  }
}
function publicProgress(status) {
  switch (status) {
    case "queued":
      return 0;
    case "claimed":
      return 5;
    case "running":
      return 10;
    case "committing":
      return 95;
    default:
      return 100;
  }
}
function makeRuntimeJobStatusRecord(job, sequence) {
  const diagnostics = publicRuntimeJobDiagnostics(job);
  return {
    sessionId: job.sessionId,
    // Control-plane jobs own an independent scope. Reusing the source
    // execution id would make finalizeExecution mistake the queued record for
    // a handler-reported progress job and terminalize it with the foreground
    // turn before the detached worker even starts.
    progressScopeId: job.jobId,
    pluginId: job.pluginId,
    runtimeId: job.runtimeId,
    jobId: job.jobId,
    state: publicState(job.status),
    progress: publicProgress(job.status),
    ...diagnostics.error ? { message: diagnostics.error } : {},
    data: {
      originTurnId: job.origin.sourceTurnId,
      durableStatus: job.status,
      ...diagnostics
    },
    sequence,
    createdAt: job.updatedAt
  };
}
function publishRuntimeJobStatusEvent(eventBus, record, incarnation) {
  if (!incarnation) {
    eventBus.rejectEmission("Runtime job is missing its session incarnation");
    return;
  }
  eventBus.emit({
    id: crypto.randomUUID(),
    type: "event",
    topic: "job",
    sessionId: record.sessionId,
    sessionIncarnation: publicIncarnationTag(incarnation),
    timestamp: record.createdAt,
    payload: {
      ...record,
      _subTopic: "job",
      _subType: "job-status.updated"
    }
  });
}
async function ownsRuntimeJobProjection(store, job) {
  const session = await store.getSession(job.sessionId);
  if (!session || session.metadata?.[SESSION_DELETION_PENDING_KEY])
    return false;
  const admitted = runtimeJobIncarnation(job.payload);
  if (admitted !== void 0 && admitted !== `incarnation:${String(session.metadata?.[SESSION_INCARNATION_KEY])}`)
    return false;
  return await getRuntimeJob(store, job) !== null;
}
async function appendRuntimeJobStatus(store, eventBus, job) {
  const record = await store.withTransaction(async (tx) => {
    try {
      await tx.compareAndSetPluginDataBatch(job.sessionId, job.pluginId, []);
    } catch (error) {
      if (error instanceof SessionNotFoundError) return void 0;
      throw error;
    }
    if (!await ownsRuntimeJobProjection(tx, job)) return void 0;
    const existing = await tx.listJobStatus(job.sessionId, {
      progressScopeId: job.jobId,
      jobId: job.jobId
    });
    const own = existing.filter(
      (row) => row.pluginId === job.pluginId && row.runtimeId === job.runtimeId
    );
    const next = makeRuntimeJobStatusRecord(
      job,
      (own.at(-1)?.sequence ?? -1) + 1
    );
    return await tx.appendJobStatus(next) ? next : void 0;
  });
  const incarnation = runtimeJobIncarnation(job.payload);
  if (record) publishRuntimeJobStatusEvent(eventBus, record, incarnation ?? "");
}
function runtimeKey(job) {
  return `${job.sessionId}\0${job.pluginId}\0${job.runtimeId}`;
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function createRuntimeJobWorker(args) {
  if (typeof args.tryWithCommitLock !== "function") {
    throw new TypeError(
      "runtime job worker requires a nonblocking commit lock"
    );
  }
  const concurrency = args.concurrency ?? DEFAULT_CONCURRENCY;
  const leaseMs = args.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError("runtime job worker concurrency must be positive");
  }
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
    throw new RangeError("runtime job worker leaseMs must be positive");
  }
  const ownerId = args.ownerId ?? crypto.randomUUID();
  const activeRuntimeKeys = /* @__PURE__ */ new Set();
  let activeCount = 0;
  let sessionCursor;
  let scheduled;
  let draining;
  let wakeTimer;
  let nextMaintenanceAt = 0;
  const hintedSessions = /* @__PURE__ */ new Set();
  let fullScanRequested = false;
  let wakeRequested = false;
  let closed = false;
  let closing;
  const activeTasks = /* @__PURE__ */ new Set();
  const executions = /* @__PURE__ */ new Set();
  const stopExecutions = /* @__PURE__ */ new Set();
  const inWorkerScope = AsyncLocalStorage.snapshot();
  const transition = async (job, from, to, extra = {}) => {
    const changed = await transitionRuntimeJob(args.store, {
      sessionId: job.sessionId,
      pluginId: job.pluginId,
      jobId: job.jobId,
      from,
      to,
      ownerId,
      ...extra
    });
    if (changed)
      await appendRuntimeJobStatus(args.store, args.eventBus, changed);
    return changed;
  };
  const runOne = async (claimed, execute) => {
    let current = claimed;
    let renewalTimer;
    let timeoutTimer;
    let stopRenewing = false;
    let commitBarrierReached = false;
    const executionAbort = new AbortController();
    let renewalTask;
    let deadlineTask;
    let onAbort;
    let execution;
    const stop = () => {
      if (current.status !== "committing") {
        executionAbort.abort(new RuntimeJobWorkerClosedError());
      }
    };
    stopExecutions.add(stop);
    if (closed) stop();
    const stopLeaseRenewal = async () => {
      stopRenewing = true;
      if (renewalTimer) clearTimeout(renewalTimer);
      await renewalTask;
    };
    const scheduleRenewal = () => {
      if (stopRenewing) return;
      renewalTimer = setTimeout(
        () => {
          renewalTask = (async () => {
            if (stopRenewing) return;
            try {
              const renewed = await renewRuntimeJobLease(args.store, {
                sessionId: current.sessionId,
                pluginId: current.pluginId,
                jobId: current.jobId,
                ownerId,
                leaseMs
              });
              if (!renewed) {
                const shouldAbort = !stopRenewing;
                stopRenewing = true;
                if (shouldAbort) {
                  executionAbort.abort(new RuntimeJobNoLongerCurrentError());
                }
                return;
              }
              if (stopRenewing) return;
              current = renewed;
              scheduleRenewal();
            } catch (error) {
              console.warn(
                `[runtime-job-worker] lease renewal failed for ${current.jobId}:`,
                errorMessage(error)
              );
              if (current.leaseExpiresAt !== void 0 && Date.now() >= Date.parse(current.leaseExpiresAt)) {
                const shouldAbort = !stopRenewing;
                stopRenewing = true;
                if (shouldAbort) {
                  executionAbort.abort(new RuntimeJobLeaseLapsedError());
                }
                return;
              }
              scheduleRenewal();
            }
          })();
        },
        Math.max(1, Math.floor(leaseMs / 3))
      );
      renewalTimer.unref?.();
    };
    try {
      executionAbort.signal.throwIfAborted();
      await appendRuntimeJobStatus(args.store, args.eventBus, claimed);
      const running = await transition(current, ["claimed"], "running");
      if (!running) return;
      current = running;
      executionAbort.signal.throwIfAborted();
      scheduleRenewal();
      const aborted = new Promise((_resolve, reject) => {
        onAbort = () => reject(executionAbort.signal.reason);
        executionAbort.signal.addEventListener("abort", onAbort, {
          once: true
        });
      });
      if (current.maxExecutionMs !== void 0) {
        timeoutTimer = setTimeout(() => {
          deadlineTask = (async () => {
            await stopLeaseRenewal();
            const timedOut = await transition(
              current,
              ["running"],
              "timed_out",
              {
                reason: "execution-deadline-exceeded",
                error: `execution exceeded ${current.maxExecutionMs}ms`
              }
            ).catch(() => null);
            if (timedOut) {
              const error = new RuntimeJobExecutionTimedOutError(
                current.maxExecutionMs
              );
              executionAbort.abort(error);
            }
          })();
        }, current.maxExecutionMs);
        timeoutTimer.unref?.();
      }
      execution = execute(current, {
        signal: executionAbort.signal,
        // A foreground turn may hold the session lock for minutes; that wait
        // is not execution. A deadline that already fired keeps its outcome.
        executionFinished: () => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
        },
        assertCurrent: async () => {
          executionAbort.signal.throwIfAborted();
          const live = await getRuntimeJob(args.store, current);
          executionAbort.signal.throwIfAborted();
          if (!live || live.status !== "running" || live.ownerId !== ownerId) {
            throw new RuntimeJobNoLongerCurrentError();
          }
        },
        beforeCommit: async (identity) => {
          executionAbort.signal.throwIfAborted();
          await stopLeaseRenewal();
          executionAbort.signal.throwIfAborted();
          commitBarrierReached = true;
          const committing = await transition(
            current,
            ["running"],
            "committing",
            identity
          );
          if (!committing) throw new RuntimeJobNoLongerCurrentError();
          current = committing;
          executionAbort.signal.throwIfAborted();
        },
        completeInTx: async (tx, result) => {
          executionAbort.signal.throwIfAborted();
          const succeeded = await transitionRuntimeJob(tx, {
            sessionId: current.sessionId,
            pluginId: current.pluginId,
            jobId: current.jobId,
            ownerId,
            from: ["committing"],
            to: "succeeded",
            ...result === void 0 ? {} : { result }
          });
          if (!succeeded) throw new RuntimeJobNoLongerCurrentError();
        },
        failInTx: async (tx, failure) => {
          executionAbort.signal.throwIfAborted();
          const failed = await transitionRuntimeJob(tx, {
            sessionId: current.sessionId,
            pluginId: current.pluginId,
            jobId: current.jobId,
            ownerId,
            from: ["committing"],
            to: "failed",
            reason: failure.reason,
            error: failure.error,
            ...failure.result === void 0 ? {} : { result: failure.result }
          });
          if (!failed) throw new RuntimeJobNoLongerCurrentError();
        }
      });
      executions.add(execution);
      const started = execution;
      void started.then(
        () => executions.delete(started),
        () => executions.delete(started)
      );
      await Promise.race([started, aborted]);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      const settled = await getRuntimeJob(args.store, current);
      const reportedFailure = settled?.status === "failed" && REPORTED_FAILURES.has(settled.reason ?? "");
      if (!settled || settled.status !== "succeeded" && !reportedFailure || settled.ownerId !== ownerId) {
        throw new Error("runtime job returned without a committed result");
      }
      current = settled;
      await appendRuntimeJobStatus(args.store, args.eventBus, settled);
    } catch (error) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      await deadlineTask;
      if (executionAbort.signal.reason instanceof RuntimeJobExecutionTimedOutError)
        return;
      await stopLeaseRenewal();
      const stale = error instanceof RuntimeJobNoLongerCurrentError || error instanceof Error && (error.name === "SessionApprovalScopeChangedError" || error.name === "SessionNotActiveError");
      const shuttingDown = error instanceof RuntimeJobWorkerClosedError;
      if (shuttingDown) {
        if (execution) await Promise.allSettled([execution]);
        await transition(
          current,
          ["claimed", "running", "committing"],
          "queued"
        ).catch(
          (transitionError) => console.warn(
            `[runtime-job-worker] failed to requeue ${current.jobId}:`,
            errorMessage(transitionError)
          )
        );
        return;
      }
      const leaseLapsed = error instanceof RuntimeJobLeaseLapsedError;
      const terminal = await transition(
        current,
        ["claimed", "running", "committing"],
        leaseLapsed ? "orphaned" : stale ? "stale" : "failed",
        {
          reason: leaseLapsed ? "lease-expired" : stale ? commitBarrierReached ? "commit-barrier-rejected" : "pre-execution-rejected" : "execution-failed",
          error: errorMessage(error)
        }
      ).catch(
        (transitionError) => console.warn(
          `[runtime-job-worker] failed to terminalize ${current.jobId}:`,
          errorMessage(transitionError)
        )
      );
      if (terminal === null && !stale && !leaseLapsed) {
        console.warn("[runtime-job-worker] completion follow-up failed", {
          sessionId: current.sessionId,
          jobId: current.jobId
        });
      }
    } finally {
      stopRenewing = true;
      if (renewalTimer) clearTimeout(renewalTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (onAbort) executionAbort.signal.removeEventListener("abort", onAbort);
      await Promise.allSettled([renewalTask, deadlineTask]);
      stopExecutions.delete(stop);
      touchedSessions.add(claimed.sessionId);
      activeRuntimeKeys.delete(runtimeKey(claimed));
      activeCount--;
      wake(claimed.sessionId);
    }
  };
  let reconciledThrough;
  const touchedSessions = /* @__PURE__ */ new Set();
  const reconcileTerminalJobs = async (scope, snapshot, snapshotStartedAt) => {
    const startedAt = snapshotStartedAt ?? Date.now();
    const since = reconciledThrough === void 0 ? -Infinity : reconciledThrough - RECONCILE_OVERLAP_MS;
    const jobs = scope === "all" ? snapshot ?? await listAllRuntimeJobs(args.store) : void 0;
    const sessionIds = jobs ? [...new Set(jobs.map((job) => job.sessionId))] : [...touchedSessions];
    touchedSessions.clear();
    for (const sessionId of sessionIds) {
      if (closed) return;
      const terminal = await pruneTerminalRuntimeJobs(
        args.store,
        sessionId,
        jobs ? jobs.filter(
          (job) => job.sessionId === sessionId && TERMINAL_RUNTIME_JOB_STATUSES.has(job.status)
        ) : await listRuntimeJobs(args.store, {
          sessionId,
          statuses: [
            "succeeded",
            "failed",
            "timed_out",
            "cancelled",
            "stale",
            "orphaned"
          ]
        })
      );
      for (const job of terminal) {
        if (closed) return;
        if (Date.parse(job.finishedAt ?? job.updatedAt) < since) continue;
        const rows = await args.store.listJobStatus(job.sessionId, {
          progressScopeId: job.jobId,
          jobId: job.jobId
        });
        const latest = rows.at(-1);
        const durableStatus = latest?.data && typeof latest.data === "object" && !Array.isArray(latest.data) ? latest.data.durableStatus : void 0;
        if (durableStatus !== job.status) {
          await appendRuntimeJobStatus(args.store, args.eventBus, job);
        }
      }
    }
    if (scope === "all") reconciledThrough = startedAt;
  };
  const drain = async () => {
    const requestedFullScan = fullScanRequested;
    const requestedSessions = [...hintedSessions];
    fullScanRequested = false;
    hintedSessions.clear();
    let maintained = false;
    let snapshot;
    if (!closed && Date.now() >= nextMaintenanceAt) {
      try {
        const snapshotStartedAt = Date.now();
        snapshot = await listAllRuntimeJobs(args.store);
        await recoverExpiredRuntimeJobs(args.store, {
          tryWithCommitLock: args.tryWithCommitLock,
          jobs: snapshot,
          onChanged: (job) => {
            const index = snapshot.findIndex(
              (entry) => entry.sessionId === job.sessionId && entry.pluginId === job.pluginId && entry.jobId === job.jobId
            );
            snapshot[index] = job;
          }
        });
        await reconcileTerminalJobs("all", snapshot, snapshotStartedAt);
        maintained = true;
        nextMaintenanceAt = Date.now() + MAINTENANCE_INTERVAL_MS;
      } catch (error) {
        nextMaintenanceAt = Date.now() + DRAIN_RETRY_MS;
        throw error;
      }
    }
    const scope = maintained || requestedFullScan ? void 0 : requestedSessions;
    if (scope?.length === 0) {
      if (!maintained) await reconcileTerminalJobs("touched");
      return;
    }
    if (!scope && !snapshot) snapshot = await listAllRuntimeJobs(args.store);
    while (!closed) {
      if (activeCount >= concurrency) {
        if (scope) for (const sessionId of scope) hintedSessions.add(sessionId);
        else fullScanRequested = true;
        return;
      }
      let prepared;
      const claimed = await claimNextRuntimeJob(args.store, {
        ownerId,
        leaseMs,
        jobs: snapshot,
        ...scope ? { sessionIds: scope } : {},
        ...sessionCursor ? { afterSessionId: sessionCursor } : {},
        excludeRuntimeKeys: activeRuntimeKeys,
        canClaim: async (job) => {
          prepared = void 0;
          if (args.canExecute && !await args.canExecute(job)) return false;
          prepared = args.prepareExecution ? await args.prepareExecution(job) : args.execute;
          return prepared !== void 0;
        }
      });
      if (!claimed) {
        if (!maintained) await reconcileTerminalJobs("touched");
        return;
      }
      sessionCursor = claimed.nextSessionCursor;
      activeCount++;
      activeRuntimeKeys.add(runtimeKey(claimed.job));
      const task = runOne(claimed.job, prepared);
      activeTasks.add(task);
      void task.then(() => activeTasks.delete(task));
    }
  };
  function wake(sessionId) {
    if (closed) return;
    if (sessionId === void 0) fullScanRequested = true;
    else hintedSessions.add(sessionId);
    schedule();
  }
  function schedule() {
    if (closed) return;
    if (draining) {
      wakeRequested = true;
      return;
    }
    if (scheduled) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    scheduled = setImmediate(() => inWorkerScope(drainScheduled));
  }
  function drainScheduled() {
    scheduled = void 0;
    let retryDrain = false;
    draining = drain().catch(() => {
      retryDrain = true;
      fullScanRequested = true;
      console.warn("[runtime-job-worker] drain failed; retry scheduled");
    }).finally(() => {
      draining = void 0;
      if (closed) return;
      if (wakeRequested) {
        wakeRequested = false;
        schedule();
        return;
      }
      const untilMaintenance = Math.max(1, nextMaintenanceAt - Date.now());
      wakeTimer = setTimeout(
        () => {
          wakeTimer = void 0;
          schedule();
        },
        retryDrain ? Math.min(DRAIN_RETRY_MS, untilMaintenance) : untilMaintenance
      );
      wakeTimer.unref?.();
    });
  }
  return {
    wake,
    close() {
      if (closing) return closing;
      closed = true;
      if (scheduled) clearImmediate(scheduled);
      if (wakeTimer) clearTimeout(wakeTimer);
      for (const stop of stopExecutions) stop();
      closing = (async () => {
        await draining;
        await Promise.allSettled(activeTasks);
        await Promise.allSettled(executions);
      })();
      return closing;
    },
    get activeCount() {
      return activeCount;
    }
  };
}
export {
  RuntimeJobNoLongerCurrentError,
  appendRuntimeJobStatus,
  createRuntimeJobWorker,
  earliestUnfinishedJobSourceStart,
  makeRuntimeJobStatusRecord,
  parseActivatedRuntimeJobPayload,
  parseStagedRuntimeJobPayload,
  publishRuntimeJobStatusEvent,
  runtimeJobIncarnation
};
