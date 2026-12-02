import {
  CONCEALED_FAILURE_MESSAGE,
  concealedRuntimeIds,
  concealRuntimeResult
} from "@covel/shared";
function registeredConcealedRuntimeIds(registry) {
  return concealedRuntimeIds(
    [...registry.getAll().values()].flatMap(
      (entry) => (entry.manifests ?? []).map((parsed) => parsed.manifest)
    )
  );
}
function isRuntimeResult(value) {
  return !!value && typeof value === "object" && typeof value.runtimeId === "string";
}
function concealResultSummaries(results, concealed) {
  return results.map(
    (result) => concealed.has(result.runtimeId) ? {
      ...result,
      output: null,
      ..."error" in result ? { error: CONCEALED_FAILURE_MESSAGE } : {}
    } : result
  );
}
function concealTurnResultRecord(record, concealed) {
  if (!concealed.size) return record;
  const conceal = (value) => isRuntimeResult(value) && concealed.has(value.runtimeId) ? concealRuntimeResult(value) : value;
  return {
    ...record,
    runtimeResults: Array.isArray(record.runtimeResults) ? record.runtimeResults.map(conceal) : record.runtimeResults,
    ...record.auditResult === void 0 ? {} : { auditResult: conceal(record.auditResult) }
  };
}
function concealRuntimeOutputRecord(record, concealed) {
  if (!concealed.has(record.runtimeId)) return record;
  const metaData = record.metaData && typeof record.metaData === "object" ? record.metaData : {};
  const toolCallList = metaData["toolCallList"];
  return {
    ...record,
    results: [],
    metaData: {
      ...metaData,
      ...Array.isArray(toolCallList) ? {
        toolCallList: toolCallList.map((call) => ({
          ...call,
          input: null,
          output: null
        }))
      } : {}
    }
  };
}
export {
  concealResultSummaries,
  concealRuntimeOutputRecord,
  concealTurnResultRecord,
  registeredConcealedRuntimeIds
};
