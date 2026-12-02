import { isLoopbackBaseUrl } from "@covel/shared";
function hasServerRuntimeJobCredentials(gateway, model, envApiKeys) {
  return hasRuntimeJobCredentials(gateway, model, { envApiKeys });
}
function hasRuntimeJobCredentials(gateway, model, options) {
  let slot;
  try {
    slot = gateway.resolveSlot(model, options);
  } catch {
    return false;
  }
  return hasResolvedRuntimeJobCredentials(slot);
}
function hasResolvedRuntimeJobCredentials(slot) {
  if (!slot) return false;
  if (slot.apiKey?.trim()) return true;
  if (isLoopbackBaseUrl(slot.baseUrl)) return true;
  return Object.entries(slot.headers ?? {}).some(
    ([name, value]) => /^(authorization|api-key|x-api-key)$/i.test(name) && Boolean(value.trim())
  );
}
export {
  hasRuntimeJobCredentials,
  hasServerRuntimeJobCredentials
};
