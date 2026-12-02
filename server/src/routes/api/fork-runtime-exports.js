async function copyForkRuntimeExports(store, snapshot, childSessionId) {
  const copied = snapshot.payload.runtimeExports.map((record) => ({
    ...record,
    sessionId: childSessionId
  }));
  for (const record of copied) await store.appendRuntimeExport(record);
  return copied;
}
export {
  copyForkRuntimeExports
};
