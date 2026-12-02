import { AsyncLocalStorage } from "node:async_hooks";
class SessionLockTimeoutError extends Error {
}
async function withBackgroundSessionLock(lock, sessionId, fn, signal) {
  for (; ; ) {
    signal?.throwIfAborted();
    let entered = false;
    try {
      return await lock.withLock(sessionId, async () => {
        entered = true;
        signal?.throwIfAborted();
        return fn();
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (entered || !signal || !(error instanceof SessionLockTimeoutError))
        throw error;
    }
  }
}
function createInProcessSessionLock(opts = {}) {
  const slowWaitMs = opts.slowWaitMs ?? 3e4;
  const locks = /* @__PURE__ */ new Map();
  const lockContext = new AsyncLocalStorage();
  const api = {
    async tryWithLock(sessionId, fn) {
      if (lockContext.getStore()?.get(sessionId)?.active) {
        return { acquired: true, value: await fn() };
      }
      if (locks.has(sessionId)) return { acquired: false, reason: "busy" };
      return { acquired: true, value: await api.withLock(sessionId, fn) };
    },
    async withLock(sessionId, fn) {
      const parentOwners = lockContext.getStore();
      if (parentOwners?.get(sessionId)?.active) return fn();
      const previousTail = locks.get(sessionId) ?? Promise.resolve();
      let release = () => {
      };
      const slot = new Promise((resolve) => {
        release = resolve;
      });
      const chain = previousTail.then(
        () => slot,
        () => slot
      );
      const waiting = locks.has(sessionId) ? setTimeout(() => {
        console.warn(
          `[session-lock] still waiting for ${sessionId} after ${slowWaitMs}ms; the current owner has not finished`
        );
      }, slowWaitMs) : void 0;
      waiting?.unref();
      locks.set(sessionId, chain);
      const owner = { active: true };
      try {
        await previousTail.catch(() => {
        }).finally(() => clearTimeout(waiting));
        return await lockContext.run(
          new Map([...parentOwners ?? [], [sessionId, owner]]),
          fn
        );
      } finally {
        owner.active = false;
        release();
        if (locks.get(sessionId) === chain) {
          locks.delete(sessionId);
        }
      }
    },
    async withLocks(keys, fn) {
      const ordered = [...new Set(keys)].sort();
      const acquire = (index) => {
        const key = ordered[index];
        return key ? api.withLock(key, () => acquire(index + 1)) : fn();
      };
      return acquire(0);
    },
    _sizeForTests: () => locks.size
  };
  return api;
}
export {
  SessionLockTimeoutError,
  createInProcessSessionLock,
  withBackgroundSessionLock
};
