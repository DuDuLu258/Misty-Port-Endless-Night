const PLAYER_INTERJECTION_SOURCE = "player-interjection";
const activeTurns = /* @__PURE__ */ new Map();
const waitingRequests = /* @__PURE__ */ new Map();
function registerActionRequest(sessionId, turnId, requestId) {
  const entry = {
    turnId,
    requestId,
    startedAt: (/* @__PURE__ */ new Date()).toISOString(),
    controller: new AbortController(),
    steering: [],
    accepted: [],
    read: 0,
    steeringOpen: true,
    finished: false
  };
  const waiting = waitingRequests.get(sessionId) ?? /* @__PURE__ */ new Set();
  waiting.add(entry);
  waitingRequests.set(sessionId, waiting);
  const leaveWaiting = () => {
    const set = waitingRequests.get(sessionId);
    if (!set?.delete(entry)) return;
    if (set.size === 0) waitingRequests.delete(sessionId);
  };
  return {
    signal: entry.controller.signal,
    beginTurn: (nextTurnId) => {
      leaveWaiting();
      entry.turnId = nextTurnId;
      entry.steeringOpen = true;
      activeTurns.set(sessionId, entry);
      return {
        signal: entry.controller.signal,
        drainSteering: () => {
          const drained = entry.steering.splice(0);
          const readAt = (/* @__PURE__ */ new Date()).toISOString();
          for (let i = 0; i < drained.length; i += 1) {
            const index = entry.read + i;
            entry.accepted[index] = { ...entry.accepted[index], readAt };
          }
          entry.read += drained.length;
          return drained;
        },
        closeSteering: () => {
          entry.steeringOpen = false;
        }
      };
    },
    closeInterjections: () => {
      entry.steeringOpen = false;
      entry.steering.length = 0;
      entry.read = 0;
      return entry.accepted.splice(0);
    },
    finish: () => {
      entry.finished = true;
      leaveWaiting();
    },
    release: () => {
      leaveWaiting();
      if (activeTurns.get(sessionId) === entry) {
        activeTurns.delete(sessionId);
      }
    }
  };
}
function steerActiveTurn(sessionId, message) {
  const entry = activeTurns.get(sessionId);
  if (!entry || entry.finished) return { refused: "no_active_turn" };
  if (!entry.steeringOpen || entry.controller.signal.aborted) {
    return { refused: "steering_closed" };
  }
  entry.steering.push(message);
  entry.accepted.push({ content: message });
  return { turnId: entry.turnId };
}
function abortActiveTurn(sessionId) {
  const active = activeTurns.get(sessionId);
  if (active && !active.finished) {
    active.controller.abort();
    return { turnId: active.turnId };
  }
  const waiting = [...waitingRequests.get(sessionId) ?? []];
  for (const entry of waiting) entry.controller.abort();
  const first = waiting[0];
  return first ? { turnId: first.turnId } : null;
}
function hasActiveTurn(sessionId) {
  return activeTurns.has(sessionId);
}
function getActiveTurn(sessionId) {
  const entry = activeTurns.get(sessionId);
  return entry ? {
    turnId: entry.turnId,
    requestId: entry.requestId,
    startedAt: entry.startedAt
  } : null;
}
export {
  PLAYER_INTERJECTION_SOURCE,
  abortActiveTurn,
  getActiveTurn,
  hasActiveTurn,
  registerActionRequest,
  steerActiveTurn
};
