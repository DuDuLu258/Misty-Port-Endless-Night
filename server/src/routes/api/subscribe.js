import { watchSubscription } from "./subscription-watch.js";
import {
  createBoundedSerialQueue,
  closeSseDelivery,
  SSE_WRITE_QUEUE_MAX
} from "./sse-delivery.js";
import { Hono } from "hono";
import { streamOwnedSSE } from "../../application-work.js";
import {
  SUBSCRIPTION_TOPICS,
  parseSubscriptionEventId,
  readRuntimeEnv
} from "@covel/shared";
import { errorBody } from "../../api-error.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import {
  checkSessionOwner,
  publicSessionIncarnation
} from "./session/session-guard.js";
const subscribeRoutes = new Hono();
const MAX_CONNECTIONS_PER_SESSION = 8;
const MAX_TOTAL_CONNECTIONS = 512;
import { createBoundedSerialQueue as createBoundedSerialQueue2 } from "./sse-delivery.js";
function createConnectionBudget(options) {
  const perSession = /* @__PURE__ */ new Map();
  let total = 0;
  return {
    reserve(sessionId) {
      const current = perSession.get(sessionId) ?? 0;
      if (current >= options.maxPerSession) {
        return { ok: false, reason: "session" };
      }
      if (total >= options.maxTotal) {
        return { ok: false, reason: "global" };
      }
      perSession.set(sessionId, current + 1);
      total += 1;
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          total -= 1;
          const remaining = (perSession.get(sessionId) ?? 1) - 1;
          if (remaining === 0) perSession.delete(sessionId);
          else perSession.set(sessionId, remaining);
        }
      };
    },
    active() {
      return total;
    }
  };
}
const connectionBudget = createConnectionBudget({
  maxTotal: MAX_TOTAL_CONNECTIONS,
  maxPerSession: MAX_CONNECTIONS_PER_SESSION
});
function deriveSseEventName(event) {
  return event.type;
}
subscribeRoutes.get(
  "/stream",
  rateLimiter({ max: readRuntimeEnv().rateLimitRpm }),
  async (c) => {
    const store = c.get("store");
    const eventBus = c.get("eventBus");
    const sessionId = c.req.query("sessionId");
    if (!sessionId) return c.json(errorBody("sessionId required"), 400);
    const connectionLease = connectionBudget.reserve(sessionId);
    if (!connectionLease.ok) {
      return c.json(
        errorBody(
          connectionLease.reason === "session" ? "Too many concurrent connections for session" : "Too many concurrent event-stream connections",
          {
            code: connectionLease.reason === "session" ? "connection_limit_exceeded" : "global_connection_limit_exceeded"
          }
        ),
        429
      );
    }
    let pendingWatch;
    let streamOwnsWatch = false;
    try {
      const watch = watchSubscription(eventBus, sessionId);
      pendingWatch = watch;
      const session = await store.getSession(sessionId);
      if (!session) return c.json(errorBody("Session not found"), 404);
      const denied = checkSessionOwner(c, session);
      if (denied) return denied;
      const expectedIncarnation = publicSessionIncarnation(session);
      const topicsParam = c.req.query("topics");
      const VALID_TOPICS = new Set(SUBSCRIPTION_TOPICS);
      if (topicsParam) {
        const parsed = topicsParam.split(",").map((t) => t.trim());
        const invalid = parsed.filter((t) => !VALID_TOPICS.has(t));
        if (invalid.length > 0) {
          return c.json(
            errorBody(`Invalid topics: ${invalid.join(", ")}`),
            400
          );
        }
      }
      const topics = topicsParam ? new Set(
        topicsParam.split(",").map((t) => t.trim())
      ) : null;
      const lastEventId = c.req.query("lastEventId") ?? c.req.header("Last-Event-ID");
      const pinnedEpoch = watch.pin();
      streamOwnsWatch = true;
      return streamOwnedSSE(c, async (stream) => {
        const sentIds = /* @__PURE__ */ new Set();
        const liveBuffer = [];
        let replaying = true;
        let heartbeatInterval;
        let resolveDone = () => {
        };
        let closing = false;
        let resetScheduled = false;
        const done = new Promise((resolve) => {
          resolveDone = resolve;
        });
        const closeStream = () => {
          if (closing) return;
          closing = true;
          writes.close();
          stream.abort();
          resolveDone();
        };
        const stillOwnsIncarnation = async () => {
          try {
            const live = await store.getSession(sessionId);
            if (!closing && live && publicSessionIncarnation(live) === expectedIncarnation) {
              return true;
            }
          } catch {
          }
          closeStream();
          return false;
        };
        const writes = createBoundedSerialQueue({
          capacity: SSE_WRITE_QUEUE_MAX,
          onOverflow: closeStream,
          onError: closeStream
        });
        const writeEvent = (event, trackReplay = true) => {
          if (closing || resetScheduled || event.sessionIncarnation !== expectedIncarnation)
            return Promise.resolve();
          if (trackReplay) sentIds.add(event.id);
          return stream.writeSSE({
            id: event.id,
            event: deriveSseEventName(event),
            data: JSON.stringify(event)
          });
        };
        const headCursor = () => {
          const head = eventBus.getEventsAfter(sessionId, 0);
          return head.epoch === void 0 ? void 0 : `${head.epoch}:${head.latestSeq}`;
        };
        const resetPayload = (reason) => {
          const replay = eventBus.getEventsAfter(sessionId, 0);
          return JSON.stringify({
            sessionId,
            reason,
            epoch: replay.epoch,
            ...replay.epoch === void 0 ? {} : { cursor: `${replay.epoch}:${replay.latestSeq}` },
            oldestSeq: replay.oldestSeq,
            latestSeq: replay.latestSeq,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
          });
        };
        try {
          let rechecking = false;
          const pendingRecheck = [];
          const receiveEvent = (event) => {
            if (closing || resetScheduled) return;
            if (event.sessionIncarnation === expectedIncarnation && event.type === "session.invalidated") {
              closeStream();
              return;
            }
            if (rechecking) {
              if (pendingRecheck.length >= SSE_WRITE_QUEUE_MAX) closeStream();
              else pendingRecheck.push(event);
              return;
            }
            if (event.sessionIncarnation !== expectedIncarnation) {
              rechecking = true;
              writes.enqueue(async () => {
                if (!await stillOwnsIncarnation() || resetScheduled) return;
                rechecking = false;
                for (const pending of pendingRecheck.splice(0))
                  receiveEvent(pending);
              });
              return;
            }
            if (topics && !topics.has(event.topic)) return;
            if (replaying) {
              if (liveBuffer.length >= SSE_WRITE_QUEUE_MAX) {
                closeStream();
                return;
              }
              liveBuffer.push(event);
              return;
            }
            writes.enqueue(() => writeEvent(event, false));
          };
          watch.activate(receiveEvent, (reset) => {
            if (reset.sessionId !== sessionId || resetScheduled) return;
            resetScheduled = true;
            if (replaying) {
              closeStream();
              return;
            }
            writes.enqueue(async () => {
              if (!await stillOwnsIncarnation()) return;
              await stream.writeSSE({
                event: "system.reset",
                data: resetPayload(reset.reason)
              });
              closeStream();
            });
          });
          stream.onAbort(() => {
            writes.close();
            closing = true;
            resolveDone();
          });
          if (stream.aborted || closing) return;
          const connectedCursor = headCursor();
          await writes.write(async () => {
            if (closing || resetScheduled) return;
            await stream.writeSSE({
              event: "system.connected",
              data: JSON.stringify({
                sessionId,
                topics: topics ? [...topics] : "all",
                cursor: connectedCursor,
                timestamp: (/* @__PURE__ */ new Date()).toISOString()
              })
            });
          });
          if (closing) return;
          if (lastEventId) {
            const cursor = parseSubscriptionEventId(lastEventId);
            const replay = eventBus.getEventsAfter(sessionId, cursor?.seq ?? 0);
            const epoch = replay.epoch ?? pinnedEpoch;
            const epochChanged = !cursor || cursor.epoch !== epoch;
            if (epochChanged || replay.gap) {
              await writes.write(async () => {
                if (closing || resetScheduled) return;
                await stream.writeSSE({
                  event: "system.reset",
                  data: JSON.stringify({
                    sessionId,
                    reason: epochChanged ? "epoch-change" : "gap",
                    epoch,
                    cursor: `${epoch}:${replay.latestSeq}`,
                    oldestSeq: replay.oldestSeq,
                    latestSeq: replay.latestSeq,
                    timestamp: (/* @__PURE__ */ new Date()).toISOString()
                  })
                });
              });
              if (closing) return;
            } else {
              for (const event of replay.events) {
                if (!topics || topics.has(event.topic)) {
                  await writes.write(() => writeEvent(event));
                  if (closing) return;
                }
              }
            }
          }
          while (liveBuffer.length > 0) {
            const batch = liveBuffer.splice(0);
            for (const event of batch) {
              if (sentIds.has(event.id)) continue;
              await writes.write(() => writeEvent(event, false));
              if (closing) return;
            }
          }
          replaying = false;
          sentIds.clear();
          heartbeatInterval = setInterval(() => {
            writes.enqueue(async () => {
              if (closing || resetScheduled) return;
              await stream.writeSSE({
                event: "system.heartbeat",
                data: JSON.stringify({ timestamp: (/* @__PURE__ */ new Date()).toISOString() })
              });
            });
          }, 3e4);
          await done;
        } catch (err) {
          console.error(
            `[subscribe] SSE stream error (session ${sessionId}):`,
            err
          );
        } finally {
          writes.close();
          liveBuffer.length = 0;
          sentIds.clear();
          watch.close();
          if (heartbeatInterval) clearInterval(heartbeatInterval);
          try {
            await writes.drain();
            await closeSseDelivery(stream);
          } finally {
            connectionLease.release();
          }
        }
      });
    } catch (err) {
      streamOwnsWatch = false;
      throw err;
    } finally {
      if (!streamOwnsWatch) {
        pendingWatch?.close();
        connectionLease.release();
      }
    }
  }
);
export {
  createBoundedSerialQueue2 as createBoundedSerialQueue,
  createConnectionBudget,
  deriveSseEventName,
  subscribeRoutes
};
