import { AsyncLocalStorage } from "node:async_hooks";
import { MAX_SETTLE_WAIT_MS } from "@covel/shared";
const DEFAULT_SETTLE_WAIT_MS = 6e4;
const MAX_POLL_INTERVAL_MS = 250;
const RETRY = /* @__PURE__ */ Symbol("retry after releasing the session lock");
function wait(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
function withAbortableLock(lock, sessionId, signal, fn) {
  signal?.throwIfAborted();
  if (!signal) return lock.withLock(sessionId, fn);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void lock.withLock(sessionId, async () => {
      signal.removeEventListener("abort", abort);
      signal.throwIfAborted();
      return fn();
    }).then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}
function createSettledSessionLock(args) {
  const pollIntervalMs = args.pollIntervalMs ?? 25;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError("settle pollIntervalMs must be positive");
  }
  const context = new AsyncLocalStorage();
  return {
    async withLock(sessionId, options, fn) {
      options.signal?.throwIfAborted();
      const parent = context.getStore();
      if (parent?.get(sessionId)?.active) return fn();
      const budget = options.waitBudget ?? {
        startedAt: performance.now(),
        deadline: Infinity
      };
      const startedAt = budget.startedAt;
      const constrainDeadline = (jobs) => {
        for (const job of jobs) {
          const maxWait = job.maxSettleWaitMs ?? DEFAULT_SETTLE_WAIT_MS;
          if (!Number.isFinite(maxWait) || maxWait <= 0) {
            throw new RangeError("maxSettleWaitMs must be positive");
          }
          budget.deadline = Math.min(
            budget.deadline,
            startedAt + Math.min(maxWait, MAX_SETTLE_WAIT_MS)
          );
        }
      };
      const runnable = (jobs) => jobs.filter((job) => job.runnable !== false);
      let pollDelay = pollIntervalMs;
      for (; ; ) {
        options.signal?.throwIfAborted();
        const pending = runnable(await args.listPendingJobs(sessionId));
        options.signal?.throwIfAborted();
        constrainDeadline(pending);
        if (pending.length > 0) {
          await options.provideCredentials?.(pending);
          options.signal?.throwIfAborted();
          args.wake?.(sessionId);
          const remaining = budget.deadline - performance.now();
          if (remaining > 0) {
            await wait(Math.min(remaining, pollDelay), options.signal);
            pollDelay = Math.min(
              pollDelay * 2,
              Math.max(pollIntervalMs, MAX_POLL_INTERVAL_MS)
            );
            continue;
          }
        }
        const result = await withAbortableLock(
          args.sessionLock,
          sessionId,
          options.signal,
          async () => {
            options.signal?.throwIfAborted();
            const listed = await args.listPendingJobs(sessionId);
            options.signal?.throwIfAborted();
            const live = runnable(listed);
            constrainDeadline(live);
            if (live.length > 0 && performance.now() < budget.deadline)
              return RETRY;
            if (live.length > 0) {
              await options.onTimeout?.({
                pendingJobIds: live.map((job) => job.jobId),
                waitedMs: Math.max(0, performance.now() - startedAt)
              });
            }
            const skipped = listed.filter((job) => job.runnable === false);
            if (skipped.length > 0) {
              await options.onSkipped?.({
                skippedJobIds: skipped.map((job) => job.jobId)
              });
            }
            options.signal?.throwIfAborted();
            const owner = { active: true };
            try {
              return await context.run(
                new Map([...parent ?? [], [sessionId, owner]]),
                fn
              );
            } finally {
              owner.active = false;
            }
          }
        );
        if (result !== RETRY) return result;
      }
    }
  };
}
export {
  createSettledSessionLock,
  withAbortableLock
};
