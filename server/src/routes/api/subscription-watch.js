import { SSE_WRITE_QUEUE_MAX } from "./sse-delivery.js";
function watchSubscription(bus, sessionId) {
  const pending = [];
  let reset;
  let receive;
  let receiveReset;
  const off = bus.onEmit((event) => {
    if (event.sessionId !== sessionId) return;
    if (receive) receive(event);
    else if (pending.length < SSE_WRITE_QUEUE_MAX) pending.push(event);
    else reset = { sessionId, reason: "transport-gap" };
  });
  const offReset = bus.onReset?.((event) => {
    if (event.sessionId !== void 0 && event.sessionId !== sessionId) return;
    const scoped = { ...event, sessionId };
    if (receiveReset) receiveReset(scoped);
    else reset = scoped;
  });
  let pin;
  let closed = false;
  return {
    /** Authorization must succeed before allocating replay state. */
    pin() {
      pin ??= bus.pin(sessionId);
      return pin.epoch;
    },
    activate(onEvent, onReset) {
      receive = onEvent;
      receiveReset = onReset;
      if (reset) onReset(reset);
      for (const event of pending.splice(0)) onEvent(event);
    },
    close() {
      if (closed) return;
      closed = true;
      off();
      offReset?.();
      pin?.release();
      pending.length = 0;
    }
  };
}
export {
  watchSubscription
};
