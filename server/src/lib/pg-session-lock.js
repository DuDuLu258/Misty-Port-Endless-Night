import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createInProcessSessionLock,
  SessionLockTimeoutError
} from "./session-lock.js";
function createPgAdvisorySessionLock(sql, opts = {}) {
  const acquireTimeoutMs = opts.acquireTimeoutMs ?? 3e4;
  const pollIntervalMs = opts.pollIntervalMs ?? 50;
  const tryReserveTimeoutMs = opts.tryReserveTimeoutMs ?? 200;
  const lockContext = new AsyncLocalStorage();
  const beginNested = (state) => {
    if (state.nestedCount === 0) {
      state.nestedIdle = new Promise((resolve) => {
        state.resolveNestedIdle = resolve;
      });
    }
    state.nestedCount += 1;
  };
  const endNested = (state) => {
    state.nestedCount -= 1;
    if (state.nestedCount === 0) {
      state.resolveNestedIdle?.();
      state.resolveNestedIdle = void 0;
    }
  };
  const unlockEntries = async (reserved, entries) => {
    for (const entry of [...entries].reverse()) {
      try {
        await reserved`SELECT pg_advisory_unlock(${entry.keyLiteral}::bigint)`;
      } catch (err) {
        console.warn(
          `[pg-session-lock] unlock failed for session ${entry.id}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  };
  const withLocks = async (lockIds, fn) => {
    const orderedIds = [...new Set(lockIds)].sort();
    if (orderedIds.length === 0) return fn();
    const keyed = orderedIds.map((id) => ({
      id,
      keyLiteral: hashSessionId(id).toString()
    }));
    const parent = lockContext.getStore();
    if (parent?.state.active) {
      const newlyLocked = keyed.filter(
        (entry) => !parent.heldKeys.has(entry.keyLiteral)
      );
      if (newlyLocked.length === 0) return fn();
      beginNested(parent.state);
      try {
        return await parent.state.localNestedLock.withLocks(
          newlyLocked.map((entry) => entry.keyLiteral),
          async () => {
            const acquired = [];
            const nestedDeadlineAt = Date.now() + acquireTimeoutMs;
            try {
              for (const entry of newlyLocked) {
                await acquireWithTimeout(
                  parent.state.reserved,
                  entry.keyLiteral,
                  nestedDeadlineAt,
                  acquireTimeoutMs,
                  pollIntervalMs,
                  entry.id
                );
                acquired.push(entry);
              }
              return await lockContext.run(
                {
                  state: parent.state,
                  heldKeys: /* @__PURE__ */ new Set([
                    ...parent.heldKeys,
                    ...acquired.map((entry) => entry.keyLiteral)
                  ])
                },
                fn
              );
            } finally {
              await unlockEntries(parent.state.reserved, acquired);
            }
          }
        );
      } finally {
        endNested(parent.state);
      }
    }
    const deadlineAt = Date.now() + acquireTimeoutMs;
    const reserved = await reserveWithDeadline(
      sql,
      deadlineAt,
      acquireTimeoutMs,
      orderedIds.join(",")
    );
    const locked = [];
    const state = {
      reserved,
      localNestedLock: createInProcessSessionLock(),
      active: true,
      nestedCount: 0,
      nestedIdle: Promise.resolve()
    };
    try {
      for (const entry of keyed) {
        await acquireWithTimeout(
          reserved,
          entry.keyLiteral,
          deadlineAt,
          acquireTimeoutMs,
          pollIntervalMs,
          entry.id
        );
        locked.push(entry);
      }
      return await lockContext.run(
        {
          state,
          heldKeys: new Set(locked.map((entry) => entry.keyLiteral))
        },
        fn
      );
    } finally {
      await state.nestedIdle;
      state.active = false;
      await unlockEntries(reserved, locked);
      reserved.release();
    }
  };
  const probeReserved = async (state, entry, heldKeys, fn, waitForNested = false) => {
    const rows = await state.reserved`
      SELECT pg_try_advisory_lock(${entry.keyLiteral}::bigint) AS locked
    `;
    if (!rows[0]?.locked) return { acquired: false, reason: "busy" };
    try {
      return {
        acquired: true,
        value: await lockContext.run(
          { state, heldKeys: /* @__PURE__ */ new Set([...heldKeys, entry.keyLiteral]) },
          fn
        )
      };
    } finally {
      if (waitForNested) await state.nestedIdle;
      await unlockEntries(state.reserved, [entry]);
    }
  };
  const tryWithLock = async (sessionId, fn) => {
    const entry = {
      id: sessionId,
      keyLiteral: hashSessionId(sessionId).toString()
    };
    const parent = lockContext.getStore();
    if (parent?.state.active) {
      if (parent.heldKeys.has(entry.keyLiteral)) {
        return { acquired: true, value: await fn() };
      }
      beginNested(parent.state);
      try {
        const nested = await parent.state.localNestedLock.tryWithLock(
          entry.keyLiteral,
          () => probeReserved(parent.state, entry, parent.heldKeys, fn)
        );
        return nested.acquired ? nested.value : { acquired: false, reason: nested.reason };
      } finally {
        endNested(parent.state);
      }
    }
    let reserved;
    try {
      reserved = await reserveWithDeadline(
        sql,
        Date.now() + tryReserveTimeoutMs,
        tryReserveTimeoutMs,
        sessionId
      );
    } catch (error) {
      if (error instanceof SessionLockTimeoutError)
        return { acquired: false, reason: "unavailable" };
      throw error;
    }
    const state = {
      reserved,
      localNestedLock: createInProcessSessionLock(),
      active: true,
      nestedCount: 0,
      nestedIdle: Promise.resolve()
    };
    try {
      return await probeReserved(state, entry, /* @__PURE__ */ new Set(), fn, true);
    } finally {
      state.active = false;
      reserved.release();
    }
  };
  return {
    withLock(sessionId, fn) {
      return withLocks([sessionId], fn);
    },
    withLocks,
    tryWithLock
  };
}
function hashSessionId(sessionId) {
  const h = createHash("sha256").update(sessionId).digest();
  const raw = h.readBigInt64BE(0);
  return raw & 0x7fffffffffffffffn;
}
async function reserveWithDeadline(sql, deadlineAt, totalTimeoutMs, sessionId) {
  const reservePromise = sql.reserve();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(
        new SessionLockTimeoutError(
          `[pg-session-lock] failed to reserve a lock connection for session ${sessionId} within ${totalTimeoutMs}ms (lock pool exhausted?)`
        )
      ),
      Math.max(0, deadlineAt - Date.now())
    );
  });
  try {
    return await Promise.race([reservePromise, timeout]);
  } catch (err) {
    void reservePromise.then((r) => r.release()).catch(() => void 0);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
async function acquireWithTimeout(reserved, keyLiteral, deadlineAt, totalTimeoutMs, pollIntervalMs, sessionId) {
  while (true) {
    const rows = await reserved`
      SELECT pg_try_advisory_lock(${keyLiteral}::bigint) AS locked
    `;
    if (rows[0]?.locked) return;
    if (Date.now() > deadlineAt) {
      throw new SessionLockTimeoutError(
        `[pg-session-lock] failed to acquire lock for session ${sessionId} within ${totalTimeoutMs}ms`
      );
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}
export {
  createPgAdvisorySessionLock,
  hashSessionId
};
