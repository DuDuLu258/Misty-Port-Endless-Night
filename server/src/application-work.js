import { setMaxListeners } from "node:events";
import { streamSSE } from "hono/streaming";
import { holdSingleFlight } from "./middleware/rate-limit.js";
import { errorBody } from "./api-error.js";
function createApplicationWork() {
  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  const owned = /* @__PURE__ */ new Set();
  const contexts = /* @__PURE__ */ new WeakSet();
  let closing;
  return {
    middleware: async (c, next) => {
      if (contexts.has(c)) return next();
      if (closing) {
        return c.json(
          errorBody("Server is shutting down", {
            code: "server_shutting_down"
          }),
          503
        );
      }
      let complete;
      const completion = new Promise((resolve) => {
        complete = resolve;
      });
      let pending = 1;
      const release = () => {
        if (--pending === 0) {
          owned.delete(completion);
          complete();
        }
      };
      owned.add(completion);
      contexts.add(c);
      c.set("requestWork", {
        signal: controller.signal,
        async track(run) {
          if (pending === 0)
            throw new Error("Request work is already complete");
          pending++;
          try {
            return await run();
          } finally {
            release();
          }
        }
      });
      try {
        await next();
      } finally {
        contexts.delete(c);
        release();
      }
    },
    close() {
      if (closing) return closing;
      closing = Promise.resolve().then(async () => {
        await Promise.all(owned);
      });
      controller.abort(
        new DOMException("Server is shutting down", "AbortError")
      );
      return closing;
    }
  };
}
function trackRequestWork(c, run) {
  const work = c.get("requestWork");
  return work ? work.track(run) : run();
}
function streamOwnedSSE(c, run) {
  return streamSSE(
    c,
    (stream) => trackRequestWork(c, async () => {
      const releaseFlight = holdSingleFlight(c);
      const signal = c.get("requestWork")?.signal;
      const abort = () => stream.abort();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      try {
        await run(stream);
      } finally {
        signal?.removeEventListener("abort", abort);
        releaseFlight();
      }
    })
  );
}
export {
  createApplicationWork,
  streamOwnedSSE,
  trackRequestWork
};
