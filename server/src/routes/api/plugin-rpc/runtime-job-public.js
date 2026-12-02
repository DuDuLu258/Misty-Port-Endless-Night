import {
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  dimensionRecordSchema,
  dimensionSettlementSummarySchema,
  dimensionSnapshotFromRecords,
  isHiddenPluginDataNamespace,
  isKernelPluginDataOwner
} from "@covel/shared";
const PUBLIC_REASON_MESSAGES = {
  "execution-failed": "Runtime job execution failed.",
  "execution-deadline-exceeded": "Runtime job execution timed out.",
  "queue-deadline-exceeded": "Runtime job timed out while waiting to execute.",
  "commit-barrier-rejected": "Runtime job stopped because its session or plugin state changed.",
  "pre-execution-rejected": "Runtime job stopped because its session or plugin state changed.",
  "cancelled-by-user": "Runtime job was cancelled by the user.",
  "lease-expired": "Runtime job was interrupted because its worker lease expired.",
  "runtime-reported-failure": "The runtime reported a failed result.",
  "follower-not-emitted": "The runtime finished without queuing its follow-up job."
};
function publicRuntimeJobDiagnostics(job) {
  let fallback;
  switch (job.status) {
    case "failed":
      fallback = "Runtime job execution failed.";
      break;
    case "timed_out":
      fallback = "Runtime job timed out.";
      break;
    case "stale":
      fallback = "Runtime job stopped because its session or plugin state changed.";
      break;
    case "orphaned":
      fallback = "Runtime job was interrupted because its worker lease expired.";
      break;
    case "cancelled":
      fallback = "Runtime job was cancelled.";
      break;
    default:
      return {};
  }
  const reason = job.reason && Object.hasOwn(PUBLIC_REASON_MESSAGES, job.reason) ? job.reason : void 0;
  return {
    ...reason ? { reason } : {},
    error: reason ? PUBLIC_REASON_MESSAGES[reason] : fallback
  };
}
function publicRuntimeJob(job) {
  const { payload, error: _error, reason: _reason, ...visible } = job;
  const expectsFollower = typeof payload === "object" && payload !== null && payload.expectFollower === true;
  return {
    ...visible,
    ...expectsFollower ? { phase: "prompt" } : {},
    ...publicRuntimeJobDiagnostics(job)
  };
}
function isPublicPluginDataRecord(record) {
  return !isHiddenPluginDataNamespace(record.namespace) && !isKernelPluginDataOwner(record.pluginId);
}
function publicPluginDataValue(record) {
  if (record.namespace === DIMENSION_DATA_NAMESPACE) {
    const parsed = dimensionRecordSchema.safeParse(record.value);
    if (!parsed.success) return void 0;
    return dimensionSnapshotFromRecords({ ["_"]: parsed.data })["_"];
  }
  if (record.namespace === DIMENSION_SETTLEMENT_NAMESPACE) {
    const parsed = dimensionSettlementSummarySchema.safeParse(record.value);
    return parsed.success ? parsed.data : void 0;
  }
  if (record.namespace !== "_runtime_jobs") return record.value;
  if (!record.value || typeof record.value !== "object" || Array.isArray(record.value)) {
    throw new Error("Invalid persisted runtime job value");
  }
  return publicRuntimeJob(record.value);
}
export {
  isPublicPluginDataRecord,
  publicPluginDataValue,
  publicRuntimeJob,
  publicRuntimeJobDiagnostics
};
