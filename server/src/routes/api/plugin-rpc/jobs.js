import { compareText } from "@covel/shared";
const RUNTIME_JOB_NAMESPACE = "_runtime_jobs";
const RUNTIME_JOB_SCHEMA_VERSION = 1;
const DEFAULT_RUNTIME_JOB_QUEUE_LIMIT = 256;
class RuntimeJobSupersededError extends Error {
  constructor() {
    super("settling job retry would overwrite a later source execution");
    this.name = "RuntimeJobSupersededError";
  }
}
class RuntimeJobQueueChangedError extends Error {
  constructor() {
    super("runtime job queue changed during enqueue; retry the transaction");
    this.name = "RuntimeJobQueueChangedError";
  }
}
class RuntimeJobQueueFullError extends Error {
  constructor(sessionId, limit) {
    super(`runtime job queue for session ${sessionId} reached limit ${limit}`);
    this.sessionId = sessionId;
    this.limit = limit;
    this.name = "RuntimeJobQueueFullError";
  }
  sessionId;
  limit;
}
const TERMINAL_RUNTIME_JOB_STATUSES = /* @__PURE__ */ new Set([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "stale",
  "orphaned"
]);
const LEGAL_RUNTIME_JOB_TRANSITIONS = {
  queued: /* @__PURE__ */ new Set(["claimed", "failed", "timed_out", "cancelled"]),
  // `→ queued`: a normal shutdown hands unfinished work back to the queue.
  claimed: /* @__PURE__ */ new Set([
    "queued",
    "running",
    "failed",
    "timed_out",
    "cancelled",
    "orphaned"
  ]),
  running: /* @__PURE__ */ new Set([
    "queued",
    "committing",
    "succeeded",
    "failed",
    "timed_out",
    "cancelled",
    "stale",
    "orphaned"
  ]),
  committing: /* @__PURE__ */ new Set([
    "queued",
    "succeeded",
    "failed",
    "timed_out",
    "cancelled",
    "stale",
    "orphaned"
  ]),
  succeeded: /* @__PURE__ */ new Set(),
  failed: /* @__PURE__ */ new Set(),
  timed_out: /* @__PURE__ */ new Set(),
  cancelled: /* @__PURE__ */ new Set(),
  stale: /* @__PURE__ */ new Set(),
  orphaned: /* @__PURE__ */ new Set()
};
function runtimeJobRowId(sessionId, pluginId, jobId) {
  return `${sessionId}:${pluginId}:${RUNTIME_JOB_NAMESPACE}:${jobId}`;
}
function nextRevision(previous, now) {
  const previousMs = Date.parse(previous);
  const nowMs = Date.parse(now);
  if (Number.isFinite(previousMs) && Number.isFinite(nowMs) && nowMs <= previousMs) {
    return new Date(previousMs + 1).toISOString();
  }
  return now;
}
function isRuntimeJobStatus(value) {
  return value === "queued" || value === "claimed" || value === "running" || value === "committing" || value === "succeeded" || value === "failed" || value === "timed_out" || value === "cancelled" || value === "stale" || value === "orphaned";
}
function fromRuntimeJobRow(row) {
  if (row.namespace !== RUNTIME_JOB_NAMESPACE || !row.value || typeof row.value !== "object") {
    return null;
  }
  const value = row.value;
  if (value.schemaVersion !== RUNTIME_JOB_SCHEMA_VERSION || value.jobId !== row.key || value.pluginId !== row.pluginId || typeof value.runtimeId !== "string" || !isRuntimeJobStatus(value.status) || typeof value.enqueuedAt !== "string" || typeof value.updatedAt !== "string" || typeof value.attempt !== "number" || !Number.isSafeInteger(value.sequence) || (value.sequence ?? 0) < 1 || !value.origin || typeof value.origin.sourceTurnId !== "string") {
    return null;
  }
  return { ...value, sessionId: row.sessionId };
}
function toRuntimeJobRow(record) {
  const { sessionId, ...value } = record;
  return {
    id: runtimeJobRowId(sessionId, record.pluginId, record.jobId),
    sessionId,
    pluginId: record.pluginId,
    namespace: RUNTIME_JOB_NAMESPACE,
    key: record.jobId,
    value,
    createdAt: record.enqueuedAt,
    updatedAt: record.updatedAt
  };
}
async function createRuntimeJob(store, args) {
  if (store.withTransaction) {
    return store.withTransaction((tx) => createRuntimeJob(tx, args));
  }
  const maxQueued = args.maxQueuedPerSession ?? DEFAULT_RUNTIME_JOB_QUEUE_LIMIT;
  if (!Number.isSafeInteger(maxQueued) || maxQueued < 1) {
    throw new RangeError("maxQueuedPerSession must be a positive safe integer");
  }
  if (args.maxQueueMs !== void 0 && args.maxQueueMs < 0) {
    throw new RangeError("maxQueueMs must be non-negative");
  }
  if (args.maxExecutionMs !== void 0 && args.maxExecutionMs <= 0) {
    throw new RangeError("maxExecutionMs must be positive");
  }
  if (args.maxSettleWaitMs !== void 0 && (!args.settle || !Number.isSafeInteger(args.maxSettleWaitMs) || args.maxSettleWaitMs <= 0)) {
    throw new RangeError(
      "maxSettleWaitMs requires settle and must be positive"
    );
  }
  const duplicate = await getRuntimeJob(store, args);
  if (duplicate) return duplicate;
  const current = await listRuntimeJobs(store, {
    sessionId: args.sessionId,
    statuses: ["queued"]
  });
  if (current.length >= maxQueued) {
    throw new RuntimeJobQueueFullError(args.sessionId, maxQueued);
  }
  const prior = await listRuntimeJobs(store, {
    sessionId: args.sessionId,
    pluginId: args.pluginId
  });
  if (args.settle && args.retryOfJobId) {
    const source = prior.find((job) => job.jobId === args.retryOfJobId);
    if (!source || prior.some(
      (job) => job.runtimeId === args.runtimeId && job.sequence > source.sequence
    ))
      throw new RuntimeJobSupersededError();
  }
  const enqueuedAt = args.enqueuedAt ?? (/* @__PURE__ */ new Date()).toISOString();
  const counterNamespace = "_runtime_job_control";
  const counter = await store.getPluginData(
    args.sessionId,
    args.pluginId,
    counterNamespace,
    "sequence"
  );
  const counterValue = counter?.value;
  const previousSequence = typeof counterValue?.sequence === "number" ? counterValue.sequence : 0;
  const sequence = prior.reduce(
    (latest, job) => Math.max(latest, job.sequence),
    previousSequence
  ) + 1;
  if (!Number.isSafeInteger(sequence))
    throw new RangeError("runtime job sequence exhausted");
  const counterUpdatedAt = counter ? nextRevision(counter.updatedAt, enqueuedAt) : enqueuedAt;
  if (!await store.compareAndSetPluginData(
    {
      id: `${args.sessionId}:${args.pluginId}:${counterNamespace}:sequence`,
      sessionId: args.sessionId,
      pluginId: args.pluginId,
      namespace: counterNamespace,
      key: "sequence",
      value: { sequence },
      createdAt: counter?.createdAt ?? enqueuedAt,
      updatedAt: counterUpdatedAt
    },
    counter?.updatedAt ?? null
  ))
    throw new RuntimeJobQueueChangedError();
  const record = {
    schemaVersion: RUNTIME_JOB_SCHEMA_VERSION,
    jobId: args.jobId,
    sessionId: args.sessionId,
    pluginId: args.pluginId,
    runtimeId: args.runtimeId,
    status: "queued",
    origin: args.origin,
    payload: args.payload,
    enqueuedAt,
    updatedAt: enqueuedAt,
    attempt: 0,
    sequence,
    ...args.settle ? { settle: args.settle } : {},
    ...args.maxSettleWaitMs !== void 0 ? { maxSettleWaitMs: args.maxSettleWaitMs } : {},
    ...args.maxQueueMs !== void 0 ? { maxQueueMs: args.maxQueueMs } : {},
    ...args.maxExecutionMs !== void 0 ? { maxExecutionMs: args.maxExecutionMs } : {},
    ...args.deadlineAt ? { deadlineAt: args.deadlineAt } : {}
  };
  const inserted = await store.compareAndSetPluginData(
    toRuntimeJobRow(record),
    null
  );
  if (!inserted) {
    const existing = await getRuntimeJob(store, args);
    if (existing) return existing;
    throw new Error(`runtime job ${args.jobId} already exists`);
  }
  return record;
}
async function getRuntimeJob(store, key) {
  const row = await store.getPluginData(
    key.sessionId,
    key.pluginId,
    RUNTIME_JOB_NAMESPACE,
    key.jobId
  );
  return row ? fromRuntimeJobRow(row) : null;
}
async function listAllRuntimeJobs(store) {
  return (await store.queryPluginData({ namespace: RUNTIME_JOB_NAMESPACE })).map(fromRuntimeJobRow).filter((job) => job !== null).sort(
    (a, b) => a.sequence - b.sequence || compareText(a.enqueuedAt, b.enqueuedAt) || compareText(a.jobId, b.jobId)
  );
}
async function listRuntimeJobs(store, args) {
  const rows = await store.queryPluginData({
    namespace: RUNTIME_JOB_NAMESPACE,
    sessionId: args.sessionId,
    ...args.pluginId ? { pluginId: args.pluginId } : {},
    ...args.statuses ? { valueFilter: { field: "status", values: args.statuses } } : {}
  });
  const jobs = rows.map(fromRuntimeJobRow).filter((job) => Boolean(job)).sort(
    (a, b) => a.sequence - b.sequence || compareText(a.enqueuedAt, b.enqueuedAt) || compareText(a.jobId, b.jobId)
  );
  return args.limit === void 0 ? jobs : jobs.slice(0, args.limit);
}
async function listSettlingRuntimeJobs(store, sessionId) {
  const session = await store.getSession(sessionId);
  if (!session) return [];
  return (await listRuntimeJobs(store, {
    sessionId,
    statuses: ["queued", "claimed", "running", "committing"]
  })).filter(
    (job) => session.activePlugins.includes(job.pluginId) && job.settle === "before-next-execution"
  );
}
async function markRunnableSettlingJobs(jobs, canStart) {
  const blockedRuntimes = /* @__PURE__ */ new Set();
  const marked = [];
  for (const job of jobs) {
    const key = `${job.sessionId}\0${job.pluginId}\0${job.runtimeId}`;
    let runnable = job.status !== "queued" || !blockedRuntimes.has(key);
    if (runnable && job.status === "queued") {
      try {
        runnable = await canStart(job);
      } catch {
        runnable = false;
      }
    }
    if (!runnable) blockedRuntimes.add(key);
    marked.push({ ...job, runnable });
  }
  return marked;
}
function withoutRun(job) {
  const {
    ownerId: _ownerId,
    leaseExpiresAt: _leaseExpiresAt,
    claimedAt: _claimedAt,
    startedAt: _startedAt,
    committingAt: _committingAt,
    backgroundTurnId: _backgroundTurnId,
    backgroundExecutionId: _backgroundExecutionId,
    result: _result,
    error: _error,
    reason: _reason,
    ...queued
  } = job;
  return queued;
}
async function transitionRuntimeJob(store, args) {
  const existing = await getRuntimeJob(store, args);
  if (!existing || !args.from.includes(existing.status)) return null;
  if (args.expectedUpdatedAt !== void 0 && existing.updatedAt !== args.expectedUpdatedAt) {
    return null;
  }
  if (!LEGAL_RUNTIME_JOB_TRANSITIONS[existing.status].has(args.to)) {
    throw new Error(
      `illegal runtime job transition: ${existing.status} -> ${args.to}`
    );
  }
  if (args.ownerId !== void 0 && existing.ownerId !== args.ownerId)
    return null;
  const suppliedNow = args.now ?? (/* @__PURE__ */ new Date()).toISOString();
  const updatedAt = nextRevision(existing.updatedAt, suppliedNow);
  const terminal = TERMINAL_RUNTIME_JOB_STATUSES.has(args.to);
  const next = {
    // A requeued job is a queued job again: no owner, lease or run of its
    // own. `attempt` stays, so the next claim counts one more.
    ...args.to === "queued" ? withoutRun(existing) : existing,
    status: args.to,
    updatedAt,
    ...args.to === "running" && !existing.startedAt ? { startedAt: updatedAt } : {},
    ...args.to === "committing" ? { committingAt: updatedAt } : {},
    ...terminal ? { finishedAt: updatedAt } : {},
    ...args.leaseExpiresAt ? { leaseExpiresAt: args.leaseExpiresAt } : {},
    ...args.backgroundTurnId ? { backgroundTurnId: args.backgroundTurnId } : {},
    ...args.backgroundExecutionId ? { backgroundExecutionId: args.backgroundExecutionId } : {},
    ...args.result !== void 0 ? { result: args.result } : {},
    ...args.error !== void 0 ? { error: args.error } : {},
    ...args.reason !== void 0 ? { reason: args.reason } : {}
  };
  const swapped = await store.compareAndSetPluginData(
    toRuntimeJobRow(next),
    existing.updatedAt
  );
  return swapped ? next : null;
}
async function claimRuntimeJob(store, args) {
  if (store.withTransaction) {
    return store.withTransaction((tx) => claimRuntimeJob(tx, args));
  }
  if (!Number.isSafeInteger(args.leaseMs) || args.leaseMs <= 0) {
    throw new RangeError("leaseMs must be a positive safe integer");
  }
  const existing = await getRuntimeJob(store, args);
  if (!existing || existing.status !== "queued") return null;
  const predecessors = await listRuntimeJobs(store, {
    sessionId: args.sessionId,
    pluginId: args.pluginId
  });
  if (predecessors.some(
    (job) => job.runtimeId === existing.runtimeId && job.sequence < existing.sequence && !TERMINAL_RUNTIME_JOB_STATUSES.has(job.status)
  ))
    return null;
  const now = args.now ?? (/* @__PURE__ */ new Date()).toISOString();
  const nowMs = Date.parse(now);
  const queueDeadline = existing.maxQueueMs === void 0 ? void 0 : Date.parse(existing.enqueuedAt) + existing.maxQueueMs;
  if (queueDeadline !== void 0 && nowMs >= queueDeadline || existing.deadlineAt !== void 0 && nowMs >= Date.parse(existing.deadlineAt)) {
    await transitionRuntimeJob(store, {
      sessionId: args.sessionId,
      pluginId: args.pluginId,
      jobId: args.jobId,
      from: ["queued"],
      to: "timed_out",
      now,
      reason: "queue-deadline-exceeded"
    });
    return null;
  }
  const updatedAt = nextRevision(existing.updatedAt, now);
  const claimed = {
    ...existing,
    status: "claimed",
    ownerId: args.ownerId,
    claimedAt: updatedAt,
    updatedAt,
    attempt: existing.attempt + 1,
    leaseExpiresAt: new Date(nowMs + args.leaseMs).toISOString()
  };
  const swapped = await store.compareAndSetPluginData(
    toRuntimeJobRow(claimed),
    existing.updatedAt
  );
  return swapped ? claimed : null;
}
async function renewRuntimeJobLease(store, args) {
  if (!Number.isSafeInteger(args.leaseMs) || args.leaseMs <= 0) {
    throw new RangeError("leaseMs must be a positive safe integer");
  }
  const existing = await getRuntimeJob(store, args);
  if (!existing || existing.ownerId !== args.ownerId || !["claimed", "running", "committing"].includes(
    existing.status
  )) {
    return null;
  }
  const now = args.now ?? (/* @__PURE__ */ new Date()).toISOString();
  const updatedAt = nextRevision(existing.updatedAt, now);
  const renewed = {
    ...existing,
    updatedAt,
    leaseExpiresAt: new Date(Date.parse(now) + args.leaseMs).toISOString()
  };
  const swapped = await store.compareAndSetPluginData(
    toRuntimeJobRow(renewed),
    existing.updatedAt
  );
  return swapped ? renewed : null;
}
async function claimNextRuntimeJob(store, args) {
  const jobs = args.jobs ?? (args.sessionIds ? void 0 : await listAllRuntimeJobs(store));
  const sessionIds = [
    ...new Set(
      args.sessionIds ?? jobs.filter((job) => job.status === "queued").map((job) => job.sessionId)
    )
  ].sort();
  if (sessionIds.length === 0) return null;
  const cursorIndex = args.afterSessionId ? sessionIds.indexOf(args.afterSessionId) : -1;
  const rotated = [
    ...sessionIds.slice(cursorIndex + 1),
    ...sessionIds.slice(0, cursorIndex + 1)
  ];
  for (const sessionId of rotated) {
    const candidates = jobs ? jobs.filter(
      (job) => job.sessionId === sessionId && job.status === "queued"
    ) : await listRuntimeJobs(store, {
      sessionId,
      statuses: ["queued"]
    });
    for (const candidate of candidates) {
      if (args.excludeRuntimeKeys?.has(
        `${candidate.sessionId}\0${candidate.pluginId}\0${candidate.runtimeId}`
      )) {
        continue;
      }
      if (args.canClaim && !await args.canClaim(candidate)) continue;
      const claimed = await claimRuntimeJob(store, {
        sessionId,
        pluginId: candidate.pluginId,
        jobId: candidate.jobId,
        ownerId: args.ownerId,
        leaseMs: args.leaseMs
      });
      if (claimed) return { job: claimed, nextSessionCursor: sessionId };
    }
  }
  return null;
}
const RETAINED_TERMINAL_RUNTIME_JOBS = 20;
async function pruneTerminalRuntimeJobs(store, sessionId, jobs, keep = RETAINED_TERMINAL_RUNTIME_JOBS) {
  const terminalByRuntime = /* @__PURE__ */ new Map();
  for (const job of jobs) {
    if (!TERMINAL_RUNTIME_JOB_STATUSES.has(job.status)) continue;
    const key = `${job.pluginId}\0${job.runtimeId}`;
    const group = terminalByRuntime.get(key) ?? [];
    group.push(job);
    terminalByRuntime.set(key, group);
  }
  const pruned = /* @__PURE__ */ new Set();
  for (const group of terminalByRuntime.values()) {
    for (const job of group.slice(0, Math.max(0, group.length - keep))) {
      await store.deletePluginData(
        sessionId,
        job.pluginId,
        RUNTIME_JOB_NAMESPACE,
        job.jobId
      );
      pruned.add(job.jobId);
    }
  }
  if (pruned.size > 0) await store.deleteJobStatus(sessionId, [...pruned]);
  return pruned.size === 0 ? jobs : jobs.filter((job) => !pruned.has(job.jobId));
}
async function recoverExpiredRuntimeJobs(store, opts) {
  const now = opts.now ?? (/* @__PURE__ */ new Date()).toISOString();
  const nowMs = Date.parse(now);
  let timedOut = 0;
  let orphaned = 0;
  const jobs = opts.jobs ?? await listAllRuntimeJobs(store);
  {
    for (const job of jobs) {
      if (job.status === "queued") {
        const queueDeadline = job.maxQueueMs === void 0 ? void 0 : Date.parse(job.enqueuedAt) + job.maxQueueMs;
        if (queueDeadline !== void 0 && nowMs >= queueDeadline || job.deadlineAt !== void 0 && nowMs >= Date.parse(job.deadlineAt)) {
          const changed = await transitionRuntimeJob(store, {
            sessionId: job.sessionId,
            pluginId: job.pluginId,
            jobId: job.jobId,
            from: ["queued"],
            to: "timed_out",
            now,
            reason: "queue-deadline-exceeded"
          });
          if (changed) {
            timedOut++;
            opts.onChanged?.(changed);
          }
        }
        continue;
      }
      if ((job.status === "claimed" || job.status === "running" || job.status === "committing") && job.leaseExpiresAt !== void 0 && nowMs >= Date.parse(job.leaseExpiresAt)) {
        const recover = () => transitionRuntimeJob(store, {
          sessionId: job.sessionId,
          pluginId: job.pluginId,
          jobId: job.jobId,
          from: [job.status],
          to: "orphaned",
          now,
          expectedUpdatedAt: job.updatedAt,
          reason: "lease-expired",
          error: "runtime job owner stopped renewing its lease"
        });
        if (job.status === "committing") {
          const recovered = await opts.tryWithCommitLock(
            job.sessionId,
            recover
          );
          if (recovered.acquired && recovered.value) {
            orphaned++;
            opts.onChanged?.(recovered.value);
          }
        } else {
          const recovered = await recover();
          if (recovered) {
            orphaned++;
            opts.onChanged?.(recovered);
          }
        }
      }
    }
  }
  return { timedOut, orphaned };
}
export {
  RuntimeJobQueueFullError,
  RuntimeJobSupersededError,
  TERMINAL_RUNTIME_JOB_STATUSES,
  claimNextRuntimeJob,
  claimRuntimeJob,
  createRuntimeJob,
  getRuntimeJob,
  listAllRuntimeJobs,
  listRuntimeJobs,
  listSettlingRuntimeJobs,
  markRunnableSettlingJobs,
  pruneTerminalRuntimeJobs,
  recoverExpiredRuntimeJobs,
  renewRuntimeJobLease,
  transitionRuntimeJob
};
