import { commitExecution as commitRuntimeExecution } from "@covel/runtime";
function scheduleMemoryIngest(memory, sessionId) {
  if (!memory) return;
  void memory.ingest(sessionId).catch(() => {
    console.warn(`[memory] ingestion failed for ${sessionId}`);
  });
}
async function commitExecution(args) {
  const outcome = await commitRuntimeExecution(args);
  if (outcome.status === "committed") {
    scheduleMemoryIngest(args.memorySystem, args.execution.commit.sessionId);
  }
  return outcome;
}
export {
  commitExecution,
  scheduleMemoryIngest
};
