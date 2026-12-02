import {
  setTraceRetentionPlayerSource,
  TRACE_RETENTION_SETTING_KEY,
  traceRetentionDaysFromSetting
} from "@covel/shared";
function installTraceRetentionSource(settings) {
  setTraceRetentionPlayerSource(
    settings.playerWritable ? () => traceRetentionDaysFromSetting(
      settings.stored(TRACE_RETENTION_SETTING_KEY)
    ) : void 0
  );
}
export {
  installTraceRetentionSource
};
