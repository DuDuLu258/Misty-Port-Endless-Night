import { WORLD_AUTHORING_IDLE_TIMEOUT_MS } from "@covel/shared";
function parseIdleTimeoutMs(value) {
  if (value === void 0) return {};
  const { min, max } = WORLD_AUTHORING_IDLE_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return { error: `idleTimeoutMs must be an integer from ${min} to ${max}` };
  }
  return { value };
}
export {
  parseIdleTimeoutMs
};
