import { publicSessionIncarnation } from "./session-guard.js";
function sessionEventBus(bus, session) {
  return scopeSessionEvents(bus, session.id, publicSessionIncarnation(session));
}
function scopeSessionEvents(bus, sessionId, incarnation) {
  return {
    ...bus,
    onEmit(callback) {
      return bus.onEmit((event) => {
        if (event.sessionId === sessionId && event.sessionIncarnation === incarnation)
          callback(event);
      });
    },
    emit(message) {
      if (!incarnation) {
        bus.rejectEmission("Session event producer has no incarnation");
        return;
      }
      if (message.sessionId !== sessionId) {
        bus.rejectEmission("Session event producer changed its audience");
        return;
      }
      if (message.sessionIncarnation !== void 0 && message.sessionIncarnation !== incarnation) {
        bus.rejectEmission(
          "Session event producer cannot relabel another incarnation"
        );
        return;
      }
      bus.emit({ ...message, sessionIncarnation: incarnation });
    }
  };
}
function invalidateSessionEvents(bus, session) {
  sessionEventBus(bus, session).emit({
    id: crypto.randomUUID(),
    type: "event",
    topic: "system",
    sessionId: session.id,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    payload: { _subType: "session.invalidated" }
  });
}
export {
  invalidateSessionEvents,
  scopeSessionEvents,
  sessionEventBus
};
