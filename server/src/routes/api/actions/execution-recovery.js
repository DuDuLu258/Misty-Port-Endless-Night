import { z } from "zod";
import { getActiveTurn } from "../turn-control.js";
import { ActionRejectedError } from "./action-rejection.js";
const recoveryActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start_session"), payload: z.object({}) }),
  z.object({ type: z.literal("retry_turn"), payload: z.object({}) }),
  z.object({
    type: z.literal("send_message"),
    payload: z.object({
      content: z.string().min(1),
      inputMessageId: z.string().min(1).optional()
    })
  }),
  z.object({
    type: z.literal("execute_command"),
    payload: z.object({
      command: z.string().min(1),
      inputMessageId: z.string().min(1).optional()
    })
  }),
  z.object({
    type: z.literal("retry_failed_runtimes"),
    payload: z.object({
      retryFromTurnId: z.string().min(1),
      runtimeIds: z.array(z.string().min(1)).min(1).max(20).refine((ids) => new Set(ids).size === ids.length).transform((ids) => [...ids].sort())
    })
  }),
  z.object({
    type: z.literal("retry_runtime"),
    payload: z.object({
      runtimeId: z.string().min(1),
      retryFromTurnId: z.string().optional()
    })
  })
]);
function recoveryAction(type, payload, continuation = false) {
  if (continuation) return { type: "retry_turn", payload: {} };
  const parsed = recoveryActionSchema.safeParse({ type, payload });
  return parsed.success ? parsed.data : void 0;
}
async function getSessionExecutionStatus(store, sessionId, lock) {
  const active = getActiveTurn(sessionId);
  if (active) return { state: "running", ...active };
  if (lock?.tryWithLock) {
    const result2 = await lock.tryWithLock(
      sessionId,
      () => readExecutionStatus(store, sessionId)
    );
    if (result2.acquired) return result2.value;
    return { state: result2.reason === "busy" ? "running" : "unknown" };
  }
  const result = await readExecutionStatus(store, sessionId);
  const newlyActive = getActiveTurn(sessionId);
  return newlyActive ? { state: "running", ...newlyActive } : result;
}
async function readExecutionStatus(store, sessionId) {
  const [started] = await store.queryTraceEvents(sessionId, {
    types: ["turn.started"],
    newestFirst: true,
    limit: 1
  });
  const trailing = started ? await store.queryTraceEvents(sessionId, {
    turnId: started.turnId,
    types: ["turn.completed", "turn.failed"]
  }) : [];
  const newlyActive = getActiveTurn(sessionId);
  if (newlyActive) return { state: "running", ...newlyActive };
  if (!started) return { state: "idle" };
  const payload = started.payload ?? {};
  const identity = {
    turnId: started.turnId,
    startedAt: started.createdAt,
    ...payload.origin === "player" || payload.origin === "continuation" ? { origin: payload.origin } : {},
    ...typeof payload.requestId === "string" ? { requestId: payload.requestId } : {}
  };
  const terminal = trailing.find(
    (event) => event.turnId === started.turnId && event.type === "turn.completed"
  );
  const terminalPayload = terminal?.payload;
  if (terminalPayload?.committed === true)
    return { ...identity, state: "completed" };
  const [artifact] = await store.queryTurnResults(sessionId, {
    turnId: started.turnId,
    limit: 1
  });
  if (artifact?.commitStatus === "committed" || terminal && !artifact && terminalPayload?.committed !== false) {
    return { ...identity, state: "completed" };
  }
  const failed = terminalPayload?.committed === false || artifact?.commitStatus === "failed" || trailing.some(
    (event) => event.turnId === started.turnId && event.type === "turn.failed"
  );
  const parsed = recoveryActionSchema.safeParse(payload.recoveryAction);
  const retry = parsed.success ? parsed.data : void 0;
  return {
    ...identity,
    state: failed ? "failed" : "interrupted",
    ...typeof terminalPayload?.abortReason === "string" ? { abortReason: terminalPayload.abortReason } : {},
    ...retry ? { retry } : {}
  };
}
async function assertRecoverableTurn(store, sessionId, turnId, action) {
  if (turnId === void 0) return;
  const status = await getSessionExecutionStatus(store, sessionId);
  if (typeof turnId !== "string" || status.turnId !== turnId || !status.retry || action && JSON.stringify(recoveryAction(action.type, action.payload)) !== JSON.stringify(status.retry) || status.state !== "interrupted" && status.state !== "failed") {
    throw new ActionRejectedError(
      "The previous turn is no longer available for recovery. Refresh its status before retrying.",
      "recovery_unavailable"
    );
  }
  return status;
}
export {
  assertRecoverableTurn,
  getSessionExecutionStatus,
  recoveryAction
};
