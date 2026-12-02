function memoryIngestLockId(sessionId) {
  return `memory-ingest:${JSON.stringify([sessionId])}`;
}
function withMemoryIngestLock(c, sessionId, task) {
  const lock = c.get("memoryIngestLock");
  return lock ? lock.withLock(memoryIngestLockId(sessionId), task) : task();
}
export {
  memoryIngestLockId,
  withMemoryIngestLock
};
