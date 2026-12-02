import { randomUUID } from "node:crypto";
import {
  SYSTEM_PROXY_IPC_VERSION,
  isSystemProxyResolveResponse
} from "@covel/shared";
const DEFAULT_TIMEOUT_MS = 35e3;
const MAX_PENDING_REQUESTS = 64;
function abortError() {
  return Object.assign(new Error("System proxy resolution was aborted."), {
    name: "AbortError"
  });
}
function createSystemProxyIpcResolver(client, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const pending = /* @__PURE__ */ new Map();
  const rejectRequest = (requestId, error) => {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    clearTimeout(request.timeout);
    request.removeAbortListener();
    request.reject(error);
  };
  const unsubscribe = client.subscribe(
    (message) => {
      if (!isSystemProxyResolveResponse(message)) return;
      const request = pending.get(message.requestId);
      if (!request) return;
      if (message.error) {
        rejectRequest(
          message.requestId,
          new Error(`System proxy resolution failed: ${message.error}`)
        );
        return;
      }
      pending.delete(message.requestId);
      clearTimeout(request.timeout);
      request.removeAbortListener();
      request.resolve(message.result);
    },
    () => {
      for (const requestId of [...pending.keys()]) {
        rejectRequest(requestId, new Error("Desktop proxy IPC disconnected."));
      }
    }
  );
  const resolve = (targetUrl, signal) => {
    if (!client.connected()) {
      return Promise.reject(new Error("Desktop proxy IPC is unavailable."));
    }
    if (pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(
        new Error("Too many pending system proxy resolution requests.")
      );
    }
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolveRequest, rejectRequestPromise) => {
      const requestId = randomUUID();
      const onAbort = () => rejectRequest(requestId, abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      const timeout = setTimeout(() => {
        rejectRequest(
          requestId,
          new Error(`System proxy resolution timed out after ${timeoutMs}ms.`)
        );
      }, timeoutMs);
      pending.set(requestId, {
        resolve: resolveRequest,
        reject: rejectRequestPromise,
        timeout,
        removeAbortListener: () => signal?.removeEventListener("abort", onAbort)
      });
      try {
        client.send(
          {
            type: "covel:system-proxy:resolve",
            version: SYSTEM_PROXY_IPC_VERSION,
            requestId,
            url: targetUrl
          },
          (error) => {
            if (error) rejectRequest(requestId, error);
          }
        );
      } catch (error) {
        rejectRequest(
          requestId,
          error instanceof Error ? error : new Error(String(error))
        );
      }
    });
  };
  return {
    resolve,
    dispose: () => {
      unsubscribe();
      for (const requestId of [...pending.keys()]) {
        rejectRequest(requestId, new Error("System proxy resolver disposed."));
      }
    }
  };
}
let processResolver;
function hasDesktopSystemProxyIpc(env, send) {
  return env.COVEL_DESKTOP_SYSTEM_PROXY_IPC === "1" && typeof send === "function";
}
function getDesktopSystemProxyResolver() {
  if (!hasDesktopSystemProxyIpc(process.env, process.send)) return void 0;
  processResolver ??= createSystemProxyIpcResolver({
    connected: () => process.connected,
    send: (request, callback) => {
      process.send(request, callback);
    },
    subscribe: (onMessage, onDisconnect) => {
      process.on("message", onMessage);
      process.on("disconnect", onDisconnect);
      return () => {
        process.off("message", onMessage);
        process.off("disconnect", onDisconnect);
      };
    }
  });
  return processResolver.resolve;
}
export {
  createSystemProxyIpcResolver,
  getDesktopSystemProxyResolver,
  hasDesktopSystemProxyIpc
};
