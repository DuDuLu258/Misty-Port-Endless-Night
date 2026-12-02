function createRuntimeJobCredentials(options = {}) {
  const defaultTtlMs = options.defaultTtlMs ?? 3e5;
  if (!Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0) {
    throw new RangeError("credential defaultTtlMs must be positive");
  }
  const now = options.now ?? Date.now;
  const entries = /* @__PURE__ */ new Map();
  const remove = (id) => {
    const entry = entries.get(id);
    if (entry) clearTimeout(entry.timer);
    entries.delete(id);
  };
  const matches = (entry, key) => entry.key.sessionId === key.sessionId && entry.key.expectedSessionIncarnation === key.expectedSessionIncarnation;
  const prune = () => {
    const current = now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= current) remove(id);
    }
  };
  return {
    /** Register before publishing a queued job; discard on transaction rollback. */
    register(key, services, ttlMs = defaultTtlMs) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError("credential ttlMs must be positive");
      }
      prune();
      const existing = entries.get(key.jobId);
      if (existing) return;
      const timer = setTimeout(() => remove(key.jobId), ttlMs);
      timer.unref?.();
      entries.set(key.jobId, {
        key: { ...key },
        services,
        expiresAt: now() + ttlMs,
        timer
      });
    },
    /** Only call after authenticating this request against the live session. */
    provide(jobs, services, ttlMs = defaultTtlMs) {
      for (const job of jobs) this.register(job, services, ttlMs);
    },
    peek(key) {
      prune();
      const entry = entries.get(key.jobId);
      return entry && matches(entry, key) ? entry.services : void 0;
    },
    take(key) {
      const services = this.peek(key);
      if (services) remove(key.jobId);
      return services;
    },
    discard(key) {
      const entry = entries.get(key.jobId);
      if (entry && matches(entry, key)) remove(key.jobId);
    },
    clearSession(sessionId) {
      for (const [id, entry] of entries) {
        if (entry.key.sessionId === sessionId) remove(id);
      }
    },
    clear() {
      for (const id of entries.keys()) remove(id);
    },
    get size() {
      prune();
      return entries.size;
    }
  };
}
export {
  createRuntimeJobCredentials
};
