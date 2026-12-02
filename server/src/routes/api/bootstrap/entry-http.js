import { AsyncLocalStorage } from "node:async_hooks";
import { fetchWithRetry, validateBaseUrlForPlugin } from "@covel/ai-provider";
import { enforceHttpPermissions } from "@covel/runtime";
const wireEndpoints = new AsyncLocalStorage();
function originOf(input) {
  try {
    return new URL(typeof input === "string" ? input : input.href).origin;
  } catch {
    return void 0;
  }
}
function withWireEndpoint(pluginId, config, fn) {
  const baseUrl = config && typeof config === "object" ? Reflect.get(config, "baseUrl") : void 0;
  const origin = typeof baseUrl === "string" ? originOf(baseUrl) : void 0;
  return origin ? wireEndpoints.run({ pluginId, origin }, fn) : fn();
}
function createEntryHttp(pluginId, isCommunity, httpPermissions) {
  const raw = {
    fetchWithRetry,
    validateBaseUrl: validateBaseUrlForPlugin
  };
  if (!isCommunity) return raw;
  const checked = enforceHttpPermissions(raw, {
    isCommunity,
    httpPermissions,
    runtimeId: pluginId
  });
  return {
    validateBaseUrl: raw.validateBaseUrl,
    fetchWithRetry(input, init) {
      const endpoint = wireEndpoints.getStore();
      if (endpoint?.pluginId === pluginId && originOf(input) === endpoint.origin)
        return raw.fetchWithRetry(input, init);
      return checked.fetchWithRetry(input, init);
    }
  };
}
function withCallSignal(http, signal) {
  return {
    validateBaseUrl: (url) => http.validateBaseUrl(url),
    fetchWithRetry: (input, init) => http.fetchWithRetry(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal
    })
  };
}
export {
  createEntryHttp,
  withCallSignal,
  withWireEndpoint
};
