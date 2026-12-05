import { sessionEventBus } from "./session/session-events.js";
import {
  createBoundedSerialQueue,
  closeSseDelivery,
  SSE_WRITE_QUEUE_MAX
} from "./sse-delivery.js";
import { commitExecution } from "./commit-execution.js";
import { resolveMediaImageFlow } from "./media-image-flow.js";
import { listRuntimeJobs } from "./plugin-rpc/jobs.js";
import {
  announceQueuedRuntimeJobs,
  announceDeferredRuntimeJobs,
  withSettledExecutionLock,
  requestJobServices
} from "./plugin-rpc/settled-request.js";
import { Hono } from "hono";
import { streamOwnedSSE } from "../../application-work.js";
import {
  applyIsolatedRuntimes,
  droppedEmitter,
  droppedUpstream,
  executeTurn,
  settleDroppedInputs,
  createInteractionSubmitter,
  createTraceRecorder,
  createTurnEmitter,
  InteractionSubmissionError,
  FormRejectedError,
  FormValidatorFailedError,
  snapshotUserSettings
} from "@covel/runtime";
import {
  FORWARDED_EVENT_TYPES,
  PLAYER_ABORT_REASON,
  concealedRuntimeIds,
  readRuntimeEnv,
  validateActionRequest
} from "@covel/shared";
import {
  errorBody,
  logRequestError,
  SESSION_BUSY_CODE,
  SESSION_BUSY_MESSAGE
} from "../../api-error.js";
import { SessionLockTimeoutError } from "../../lib/session-lock.js";
import { rateLimiter } from "../../middleware/rate-limit.js";
import {
  enqueueDeferredRuntimeJobs,
  enqueueEventFollowers
} from "./plugin-rpc/runtime-job-enqueue.js";
import {
  readPluginUserSettings,
  loadSessionPluginUserSettings
} from "./plugin-user-settings.js";
import {
  PLAYER_INTERJECTION_SOURCE,
  registerActionRequest
} from "./turn-control.js";
import { ActionRejectedError } from "./actions/action-rejection.js";
import {
  assertRecoverableTurn,
  recoveryAction
} from "./actions/execution-recovery.js";
import { resolveSessionById } from "./session/session-guard.js";
import { projectWugangMemory } from "../../wugang-memory.js";
import { projectWugangOffline } from "../../wugang-offline.js";
import { prepareWugangGuidance } from "../../wugang-guidance.js";
import { decorateCompletion, trackModelFailure } from "../../lib/model-failure-hint.js";
import { readLockedSession } from "./session/locked-mutation.js";
import { retryPendingDimensionSettlements } from "./actions/dimension-settlement-retry.js";
import { preflightActionApprovals } from "./actions/approval-preflight.js";
import { preflightFormApprovals } from "./plugin-rpc/form-approvals.js";
import { buildTurnExecutorDeps } from "./turn-execution-deps.js";
import { buildSessionHookScope } from "./session/hook-scope.js";
import {
  prepareRuntimeRetry,
  settleRuntimeRetry
} from "./actions/runtime-retry.js";
const actionRoutes = new Hono();
async function entryRejection(response) {
  const body = await response.json();
  return typeof body.error === "string" ? new ActionRejectedError(body.error, body.code) : new ActionRejectedError(
    "Plugin approval is required",
    "approval_required"
  );
}
async function afterCommit(sessionId, step, run) {
  try {
    await run();
  } catch (error) {
    console.warn(
      `[actions] ${step} failed for ${sessionId} after the turn settled:`,
      error
    );
  }
}
actionRoutes.post("/", rateLimiter({ max: 30 }), async (c) => {
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  const rootEventBus = c.get("eventBus");
  const mediaStore = c.get("mediaStore");
  const prepareToolsForSession = c.get("prepareToolsForSession");
  const rawBody = await c.req.json().catch(() => null);
  const bodyResult = validateActionRequest(rawBody);
  if (!bodyResult.ok) {
    return c.json(
      errorBody(bodyResult.error, { code: "invalid_action_request" }),
      400
    );
  }
  const body = bodyResult.value;
  const { requestId, type, sessionId, model, payload } = body;
  const isRuntimeRetry = type === "retry_runtime" || type === "retry_failed_runtimes";
  const decodedUserSettings = readPluginUserSettings(c);
  if (!decodedUserSettings.ok) return decodedUserSettings.response;
  const guard = await resolveSessionById(c, sessionId);
  if (!guard.ok) return guard.response;
  const session = guard.session;
  if (session.status !== "active") {
    return c.json(
      errorBody(
        `session is ${session.status}; it must be active to accept actions`,
        { code: "session_not_active" }
      ),
      409
    );
  }
  const eventBus = sessionEventBus(rootEventBus, session);
  const approval = preflightActionApprovals(c, session, body);
  if (approval) return approval;
  if (type === "submit_interaction") {
    const formApproval = await preflightFormApprovals(c, session, payload);
    if (formApproval) return formApproval;
  }
  const ensureEmbeddingLock = c.get("ensureEmbeddingLock");
  if (ensureEmbeddingLock) {
    try {
      await ensureEmbeddingLock(sessionId);
    } catch (err) {
      console.warn(
        `[actions] embedding lock failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  const playerMessage = type === "send_message" ? payload.content : type === "execute_command" ? payload.command : "";
  const turnId = crypto.randomUUID();
  const effectiveLocale = session.locale;
  const sessionPlugins = session.activePlugins;
  if (type === "start_session" && (!sessionPlugins || sessionPlugins.length === 0)) {
    return c.json(
      errorBody(
        "Session has no active plugins. Create the session with an explicit plugin set (or a world whose manifest seeds one) before starting it.",
        { code: "no_active_plugins" }
      ),
      400
    );
  }
  let activeRuntimes = [];
  return streamOwnedSSE(c, async (stream) => {
    const credentialKeys = [];
    let seq = 0;
    const traceId = crypto.randomUUID();
    let currentTurnId = turnId;
    const control = registerActionRequest(sessionId, turnId, requestId);
    let commitStatusSettled = false;
    let hasStartedTurn = false;
    let currentRetryScope;
    function makeEnvelope(eventType, eventPayload) {
      return {
        type: eventType,
        requestId,
        traceId,
        sessionId,
        turnId: currentTurnId,
        flowId: traceId,
        seq: seq++,
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        payload: { ...eventPayload, ...currentRetryScope }
      };
    }
    const writes = createBoundedSerialQueue({
      capacity: SSE_WRITE_QUEUE_MAX,
      onOverflow: () => stream.abort(),
      onError: () => stream.abort()
    });
    stream.onAbort(() => writes.close());
    if (stream.aborted) writes.close();
    // 模型未配置：首次启动最常见。把内核的英文失败信息换成"去哪儿配置"，
    // 原信息保留在 detail 里（逻辑见 ../../lib/model-failure-hint.js）。
    const modelFailureState = { modelUnconfigured: false };
    const writeEvent = (eventType, eventPayload) => {
      try {
        trackModelFailure(modelFailureState, eventType, eventPayload);
        const payload = decorateCompletion(
          modelFailureState,
          eventType,
          eventPayload,
          session.locale
        );
        const data = JSON.stringify(makeEnvelope(eventType, payload));
        writes.enqueue(() => stream.writeSSE({ data }));
      } catch {
        writes.close();
        stream.abort();
      }
      return Promise.resolve();
    };
    let eventBusUnsubscribe;
    const subscribeEventForwarding = () => {
      eventBusUnsubscribe = eventBus.onEmit((ev) => {
        if (ev.sessionId !== sessionId) return;
        if (!FORWARDED_EVENT_TYPES.has(ev.type)) return;
        writeEvent(ev.type, {
          ...ev.payload
        }).catch(() => {
        });
      });
    };
    const stoppedOutcome = {
      resultCount: 0,
      durationMs: 0,
      abortReason: PLAYER_ABORT_REASON,
      committed: false,
      fanOutFailed: false,
      continues: false
    };
    const recordStoppedContinuation = async (stoppedTurnId) => {
      await afterCommit(
        sessionId,
        "recording the stopped opening",
        async () => {
          const recorder = createTraceRecorder(
            store,
            sessionId,
            stoppedTurnId,
            traceId
          );
          await recorder.turnStarted({
            runtimeCount: 0,
            requestId,
            origin: "continuation",
            recoveryAction: recoveryAction(type, payload, true)
          });
          await recorder.turnCompleted({
            durationMs: 0,
            resultCount: 0,
            committed: false,
            abortReason: PLAYER_ABORT_REASON
          });
        }
      );
    };
    const runTurnOnce = async (turnArgs) => {
      let turnOrigin = turnArgs.origin;
      currentTurnId = turnArgs.turnId;
      commitStatusSettled = false;
      hasStartedTurn = false;
      currentRetryScope = void 0;
      const stopBeforeStart = async () => {
        if (turnArgs.origin === "continuation")
          await afterCommit(
            sessionId,
            "recording the stopped opening",
            () => c.get("sessionLock").withLock(
              sessionId,
              () => recordStoppedContinuation(turnArgs.turnId)
            )
          );
        return stoppedOutcome;
      };
      if (control.signal.aborted) return stopBeforeStart();
      const readLiveActionSession = async () => {
        c.get("requestWork")?.signal.throwIfAborted();
        const live = await readLockedSession({
          c,
          store,
          sessionId,
          expectedSession: session,
          allowedStatuses: ["active"]
        });
        if (live instanceof Response) throw await entryRejection(live);
        return live;
      };
      const executeCapturedTurn = async () => {
        c.get("requestWork")?.signal.throwIfAborted();
        subscribeEventForwarding();
        try {
          const liveSession = await prepareWugangGuidance(
            store,
            await readLiveActionSession(),
            c.get("worldsDirs") ?? []
          );
          await projectWugangMemory(store, liveSession, c.get("covelHome"));
          await projectWugangOffline(store, liveSession, c.get("covelHome"));
          if (turnArgs.origin !== "continuation") {
            const recovery = await assertRecoverableTurn(
              store,
              sessionId,
              payload.recoverFromTurnId,
              { type, payload }
            );
            turnOrigin = recovery?.origin ?? turnOrigin;
          }
          const inputMessageId = turnOrigin === "player" && (type === "send_message" || type === "execute_command") ? payload.inputMessageId : void 0;
          if (inputMessageId) {
            const saved = await store.getMessage(sessionId, inputMessageId);
            const savedTurnId = saved?.metadata && typeof saved.metadata === "object" ? saved.metadata.turnId : void 0;
            if (typeof savedTurnId === "string" && savedTurnId.length > 0)
              throw new ActionRejectedError(
                "This message was already sent and its turn is saved.",
                "input_already_committed"
              );
          }
          pluginRegistry.syncSessionActivations(
            sessionId,
            liveSession.activePlugins
          );
          activeRuntimes = pluginRegistry.getActiveRuntimes(sessionId);
          const retryPlan = body.type === "retry_runtime" || body.type === "retry_failed_runtimes" ? await prepareRuntimeRetry(
            store,
            sessionId,
            body,
            activeRuntimes
          ) : void 0;
          currentRetryScope = retryPlan?.scope;
          let submission;
          if (type === "submit_interaction" && turnOrigin === "player") {
            const denied = await preflightFormApprovals(
              c,
              liveSession,
              payload
            );
            if (denied) throw await entryRejection(denied);
            const rpcRegistry = c.get("rpcRegistry");
            submission = await createInteractionSubmitter(async (request) => {
              const validator = rpcRegistry.getFormValidator(
                request.pluginId,
                request.name
              );
              if (!validator)
                throw new InteractionSubmissionError(
                  "Form validator is unavailable; activate and approve its plugin first"
                );
              return validator(request);
            }, store)(payload, { sessionId, locale: liveSession.locale });
          }
          const turnPlayerMessage = submission?.playerMessage ?? turnArgs.playerMessage;
          const submissionMessageId = submission ? crypto.randomUUID() : void 0;
          const registeredTurnControl = control.beginTurn(turnArgs.turnId);
          if (control.signal.aborted) {
            if (turnArgs.origin === "continuation")
              await recordStoppedContinuation(turnArgs.turnId);
            return { stopped: true };
          }
          const executionSignal = c.get("requestWork")?.signal;
          const turnControl = {
            ...registeredTurnControl,
            ...executionSignal ? { executionSignal } : {}
          };
          const commitSignal = executionSignal ? AbortSignal.any([control.signal, executionSignal]) : control.signal;
          commitSignal.throwIfAborted();
          const outputKindByRuntime = new Map(
            activeRuntimes.map((runtime) => [
              runtime.name,
              runtime.outputKind ?? "system"
            ])
          );
          let effectiveSession = liveSession;
          if (type === "start_session" && payload.loreOverride !== void 0 && effectiveSession.metadata?.loreOverride !== payload.loreOverride) {
            const updatedAt = (/* @__PURE__ */ new Date()).toISOString();
            const metadata = {
              ...effectiveSession.metadata,
              loreOverride: payload.loreOverride
            };
            await store.updateSession(sessionId, { metadata, updatedAt });
            effectiveSession = {
              ...effectiveSession,
              metadata,
              updatedAt
            };
          }
          const wasPreGamePending2 = effectiveSession.phase === "setup";
          const playerInputCreatedAt = (/* @__PURE__ */ new Date()).toISOString();
          const playerInputWrites = turnPlayerMessage ? {
            message: {
              id: submissionMessageId ?? (type === "send_message" || type === "execute_command" ? payload.inputMessageId : void 0) ?? crypto.randomUUID(),
              sessionId,
              role: "user",
              content: turnPlayerMessage,
              metadata: { turnId: turnArgs.turnId },
              createdAt: playerInputCreatedAt
            },
            interaction: {
              id: crypto.randomUUID(),
              sessionId,
              turnId: turnArgs.turnId,
              timestamp: playerInputCreatedAt,
              source: "player",
              channel: "web",
              type: type === "send_message" ? "message" : type === "submit_interaction" ? "form-submit" : "rpc-call",
              payload: {
                content: turnPlayerMessage,
                actionType: type
              },
              createdAt: playerInputCreatedAt
            }
          } : void 0;
          const trace2 = createTraceRecorder(
            store,
            sessionId,
            turnArgs.turnId,
            traceId,
            currentRetryScope
          );
          const emitter = createTurnEmitter({
            store,
            eventBus,
            sessionId,
            turnId: turnArgs.turnId,
            traceId,
            retryScope: currentRetryScope,
            concealedRuntimeIds: concealedRuntimeIds(activeRuntimes)
          });
          const turnStarted = {
            runtimeCount: activeRuntimes.length,
            requestId,
            origin: turnOrigin,
            // A failed follow-up turn is retried as the message it carried:
            // the answer is already stored and must not be submitted again.
            recoveryAction: submission ? turnPlayerMessage ? recoveryAction("send_message", {
              content: turnPlayerMessage,
              inputMessageId: submissionMessageId
            }) : recoveryAction("retry_turn", {}) : recoveryAction(type, payload, turnOrigin === "continuation")
          };
          if (submission) {
            const stored = submission;
            await store.withTransaction(async (tx) => {
              await stored.persist(tx);
              await createTraceRecorder(
                tx,
                sessionId,
                turnArgs.turnId,
                traceId
              ).turnStarted(turnStarted);
            });
          } else {
            await trace2.turnStarted(turnStarted);
          }
          hasStartedTurn = true;
          if (submission) {
            await writeEvent("interaction.submitted", {
              interactionTurnId: submission.turnId,
              results: submission.results,
              ...turnPlayerMessage ? {
                message: {
                  id: submissionMessageId,
                  content: turnPlayerMessage
                }
              } : {}
            });
          }
          await writeEvent("execution.started", {
            status: "executing",
            runtimeCount: activeRuntimes.length
          });
          await prepareToolsForSession?.(sessionId);
          const userSettings = snapshotUserSettings(
            await loadSessionPluginUserSettings(
              store,
              effectiveSession,
              decodedUserSettings.settings
            )
          );
          const hookScope = buildSessionHookScope({
            pluginRegistry,
            activePluginIds: effectiveSession.activePlugins,
            userSettings,
            locale: effectiveSession.locale
          });
          const turnInput = {
            sessionId,
            turnId: turnArgs.turnId,
            playerMessage: turnPlayerMessage,
            locale: effectiveLocale,
            modelOverride: model,
            // `turnOrigin` is the flow (player turn or opening) that
            // `turn.started` records for recovery; the execution of a runtime
            // retry is `manual`, so it is not counted as a player turn.
            origin: isRuntimeRetry ? "manual" : turnOrigin,
            ...turnOrigin === "player" && !isRuntimeRetry ? { logicalTurnId: crypto.randomUUID() } : {},
            userSettings,
            // Snapshot session-level per-runtime slot overrides so the
            // turn executor can consult them when resolving each runtime's
            // model. Read from the record loaded under the lock, so an edit
            // made while this request queued is honoured.
            ...effectiveSession.runtimeModelOverrides ? {
              runtimeModelOverrides: effectiveSession.runtimeModelOverrides
            } : {},
            ...turnArgs.suppressPlayerMessage ? { suppressPlayerMessage: true } : {},
            // Scoped retries share one execution and commit without counting
            // another player turn. Seeds are already checked under the lock.
            ...type === "retry_runtime" || type === "retry_failed_runtimes" ? {
              manualTrigger: {
                ...type === "retry_failed_runtimes" ? { runtimeIds: payload.runtimeIds } : { runtimeId: payload.runtimeId },
                ...currentRetryScope ? { sourceTurnId: currentRetryScope.sourceTurnId } : {},
                retrySeedResults: retryPlan?.seedResults
              }
            } : {}
          };
          const execution = await executeTurn(turnInput, activeRuntimes, {
            ...buildTurnExecutorDeps(c),
            hookScope,
            // The main turn path never passed the eventBus, so every
            // `emitSubEvent` inside the executor — including the
            // completion barrier's `turn.completed` — silently no-opped on
            // the player-facing path (found while adding the
            // fault-injection tests). Without it the barrier's only
            // observable effect was memory ingestion.
            eventBus,
            store,
            emitter,
            onDelta: async (delta) => {
              await writeEvent("narrative.delta", {
                runtimeId: delta.runtimeId,
                pluginId: delta.pluginId,
                kind: outputKindByRuntime.get(delta.runtimeId) ?? "system",
                delta: delta.textDelta,
                ...delta.reset ? { reset: true } : {}
              });
            },
            onRuntimeStart: async (info) => {
              try {
                await trace2.runtimeStarted(info);
              } finally {
                const kind = outputKindByRuntime.get(info.runtimeId) ?? "system";
                await writeEvent("runtime.started", {
                  ...info,
                  kind,
                  label: info.pluginId + "/" + kind
                });
              }
            },
            onRuntimeComplete: async (info) => {
              try {
                if (info.status === "failed") {
                  await trace2.runtimeFailed({
                    ...info,
                    error: info.error ?? "Runtime failed"
                  });
                } else {
                  await trace2.runtimeCompleted(info);
                }
              } finally {
                const eventType = info.status === "failed" ? "runtime.failed" : info.status === "skipped" ? "runtime.skipped" : "runtime.completed";
                await writeEvent(eventType, { ...info });
              }
            },
            // Player mid-turn steering + abort.
            turnControl
          });
          const { result: result2 } = execution;
          const hookPipeline = c.get("hookPipeline");
          const queuedRuntimeJobs2 = [];
          const followerJobs2 = [];
          const registerJobCredentials = (credentialKey, maxQueueMs) => {
            const services = requestJobServices(c);
            if (!services) return;
            c.get("runtimeJobCredentials")?.register(
              credentialKey,
              services,
              maxQueueMs
            );
            credentialKeys.push(credentialKey);
          };
          const saveInterjections = async (tx, interjections) => {
            const savedAt = (/* @__PURE__ */ new Date()).toISOString();
            for (const [index, interjection] of interjections.entries()) {
              const createdAt = interjection.readAt ?? savedAt;
              await tx.appendTurnMessage({
                id: crypto.randomUUID(),
                sessionId,
                turnId: result2.turnId,
                sourceType: PLAYER_INTERJECTION_SOURCE,
                role: "user",
                content: interjection.content,
                order: index,
                createdAt
              });
              await tx.addMessage({
                id: crypto.randomUUID(),
                sessionId,
                role: "user",
                content: interjection.content,
                metadata: { turnId: result2.turnId, steered: true },
                createdAt
              });
            }
          };
          const outcome = await commitExecution({
            memorySystem: c.get("memorySystem"),
            imageFlowRuntimeIds: (await resolveMediaImageFlow(
              store,
              c.get("pluginExtensions"),
              sessionId
            ))?.assetRuntimeIds,
            completion: {
              kind: "turn",
              turnId: result2.turnId,
              durationMs: result2.durationMs
            },
            onFinalized: async (outcome2) => {
              commitStatusSettled = true;
              for (const evt of outcome2.events) {
                await writeEvent(evt.type, {
                  ...evt.payload,
                  runtimeId: evt.source.runtimeId,
                  pluginId: evt.source.pluginId
                });
              }
              for (const fp of outcome2.failedProposals) {
                await writeEvent("proposal.failed", {
                  proposalId: fp.proposal.id,
                  proposalType: fp.proposal.type,
                  runtimeId: fp.proposal.source.runtimeId,
                  pluginId: fp.proposal.source.pluginId,
                  error: fp.error
                });
              }
              for (const isolated of outcome2.isolatedRuntimes ?? []) {
                const dropped = result2.runtimeResults.find(
                  (item) => item.runtimeId === isolated.runtimeId
                );
                if (!dropped) continue;
                await writeEvent("runtime.failed", {
                  runtimeId: dropped.runtimeId,
                  pluginId: dropped.pluginId,
                  status: "failed",
                  durationMs: dropped.durationMs,
                  error: isolated.error
                });
              }
            },
            signal: commitSignal,
            store,
            execution,
            // A suspension this turn saves replaces an older one of the same
            // runtime; when that ends the older turn, its held-back jobs are
            // queued here and announced with this turn's own.
            enqueueReleasedJobsInTx: async (tx, jobs) => {
              queuedRuntimeJobs2.push(
                ...await enqueueDeferredRuntimeJobs(tx, {
                  sessionId,
                  session: effectiveSession,
                  activeRuntimes,
                  descriptors: jobs,
                  locale: effectiveLocale,
                  ...userSettings ? { userSettings } : {},
                  skipInactive: true,
                  registerCredentials: registerJobCredentials
                })
              );
            },
            extraInTx: async (tx, { droppedRuntimeIds }) => {
              const committedView = {
                runtimes: activeRuntimes,
                results: result2.runtimeResults,
                dropped: droppedRuntimeIds
              };
              const descriptors = (result2.deferredRuntimeJobs ?? []).filter((descriptor) => {
                const target = activeRuntimes.find(
                  (runtime) => runtime.name === descriptor.runtimeId
                );
                return !target || !droppedUpstream(target, committedView);
              }).map(
                (descriptor) => settleDroppedInputs(descriptor, droppedRuntimeIds)
              );
              const followers = (result2.deferredFollowers ?? []).filter(
                (follower) => !droppedEmitter(follower.triggerEvent.topic, committedView)
              );
              if (playerInputWrites) {
                await tx.commitPlayerInputMessage(playerInputWrites.message);
                await tx.saveInteractionRecord(playerInputWrites.interaction);
              }
              queuedRuntimeJobs2.push(
                ...await enqueueDeferredRuntimeJobs(tx, {
                  sessionId,
                  session: effectiveSession,
                  activeRuntimes,
                  descriptors,
                  locale: effectiveLocale,
                  ...model ? { modelOverride: model } : {},
                  ...userSettings ? { userSettings } : {},
                  registerCredentials: registerJobCredentials
                })
              );
              followerJobs2.push(
                ...await enqueueEventFollowers(tx, {
                  sessionId,
                  activeRuntimes,
                  followers,
                  sourceTurnId: result2.turnId,
                  locale: effectiveLocale,
                  ...userSettings ? { userSettings } : {}
                })
              );
              await saveInterjections(tx, control.closeInterjections());
            },
            ...hookPipeline ? { hookPipeline } : {},
            eventBus,
            emitter,
            // MediaRef canonicalization / ownership for published export values.
            ...mediaStore ? { mediaStore } : {}
          });
          const committed2 = outcome.status === "committed";
          currentRetryScope = settleRuntimeRetry(
            retryPlan,
            applyIsolatedRuntimes(
              result2.runtimeResults,
              outcome.isolatedRuntimes
            ),
            committed2
          );
          const proposalErrors = outcome.failedProposals.map((failure) => failure.error).filter(Boolean).join("; ");
          const commitError2 = committed2 ? void 0 : outcome.error || proposalErrors || "Execution commit failed";
          return {
            stopped: false,
            result: !committed2 && control.signal.aborted ? { ...result2, abortReason: PLAYER_ABORT_REASON } : result2,
            trace: trace2,
            committed: committed2,
            commitError: commitError2,
            fanOutFailed: outcome.fanOutFailed === true,
            wasPreGamePending: wasPreGamePending2,
            queuedRuntimeJobs: committed2 ? queuedRuntimeJobs2 : [],
            followerJobs: committed2 ? followerJobs2 : []
          };
        } finally {
          eventBusUnsubscribe?.();
          eventBusUnsubscribe = void 0;
        }
      };
      let locked;
      try {
        locked = await withSettledExecutionLock(
          c,
          sessionId,
          executeCapturedTurn,
          void 0,
          control.signal
        );
      } catch (error) {
        if (control.signal.aborted && !hasStartedTurn) return stopBeforeStart();
        throw error;
      }
      if (locked.stopped) return stoppedOutcome;
      const {
        result,
        trace,
        committed,
        commitError,
        fanOutFailed,
        wasPreGamePending,
        queuedRuntimeJobs,
        followerJobs
      } = locked;
      const continues = turnArgs.origin === "player" && committed && wasPreGamePending && !result.abortReason && !isRuntimeRetry && type !== "retry_turn";
      if (!continues) control.finish();
      await afterCommit(
        sessionId,
        "announcing deferred jobs",
        () => announceDeferredRuntimeJobs(
          c,
          queuedRuntimeJobs,
          (payload2) => writeEvent("runtime.deferred", payload2)
        )
      );
      await afterCommit(
        sessionId,
        "announcing queued jobs",
        async () => announceQueuedRuntimeJobs(c, followerJobs)
      );
      await afterCommit(
        sessionId,
        "recording turn.completed",
        () => trace.turnCompleted(
          {
            durationMs: result.durationMs,
            resultCount: result.runtimeResults.length,
            committed,
            ...result.abortReason ? { abortReason: result.abortReason } : {}
          },
          currentRetryScope
        )
      );
      return {
        resultCount: result.runtimeResults.length,
        durationMs: result.durationMs,
        ...result.abortReason ? { abortReason: result.abortReason } : {},
        committed,
        ...commitError ? { commitError } : {},
        fanOutFailed,
        continues
      };
    };
    try {
      if (!isRuntimeRetry)
        await retryPendingDimensionSettlements(c, {
          session,
          playerSettings: decodedUserSettings.settings,
          signal: control.signal
        });
      const first = await runTurnOnce({
        turnId,
        playerMessage,
        suppressPlayerMessage: type === "start_session",
        origin: "player"
      });
      let finalRun = first;
      if (first.continues) {
        const live = await store.getSession(sessionId).catch((error) => {
          console.warn(
            `[actions] reading ${sessionId} before the opening failed:`,
            error
          );
          return null;
        });
        if (live && live.status === "active" && live.phase === "playing") {
          finalRun = await runTurnOnce({
            turnId: crypto.randomUUID(),
            playerMessage: "",
            suppressPlayerMessage: true,
            origin: "continuation"
          });
        }
        control.finish();
      }
      await writeEvent("execution.completed", {
        runtimeCount: activeRuntimes.length,
        resultCount: finalRun.resultCount,
        durationMs: finalRun.durationMs,
        committed: finalRun.committed,
        ...finalRun.commitError ? { error: finalRun.commitError } : {},
        // Committed, but the events of some of it were not published: read the
        // stored state instead of waiting for them.
        ...first.fanOutFailed || finalRun.fanOutFailed ? { resync: true } : {},
        // Surface a turn that was aborted before producing output (e.g. a
        // TurnStart hook that refuses the turn, or the player stopping it
        // before it began) so the player gets a visible reason instead of a
        // silent empty turn.
        ...finalRun.abortReason ? { abortReason: finalRun.abortReason } : {}
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!commitStatusSettled) {
        commitStatusSettled = true;
        await store.setTurnResultCommitStatus(sessionId, currentTurnId, "failed").catch(() => {
        });
      }
      if (hasStartedTurn) {
        await store.addTraceEvent({
          id: crypto.randomUUID(),
          sessionId,
          turnId: currentTurnId,
          traceId,
          type: "turn.failed",
          payload: { error: message, requestId, ...currentRetryScope },
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        }).catch(() => {
        });
      }
      const lockBusy = err instanceof SessionLockTimeoutError;
      if (lockBusy) {
        console.warn(
          `[actions] session lock timeout for ${sessionId}: ${message}`
        );
      } else if (err instanceof ActionRejectedError) {
        console.warn(
          `[actions] action refused for ${sessionId}: ${err.code ?? "rejected"}`
        );
      } else if (err instanceof FormValidatorFailedError) {
        logRequestError(
          c,
          `[actions] form validator failed for ${sessionId}`,
          err.cause
        );
      } else {
        console.error(
          `[actions] turn failed for ${sessionId}: ${message}`,
          err
        );
      }
      const isDev = readRuntimeEnv().nodeEnv !== "production";
      await writeEvent(
        "error.occurred",
        lockBusy ? { message: SESSION_BUSY_MESSAGE, code: SESSION_BUSY_CODE } : err instanceof ActionRejectedError ? { message: err.message, ...err.code ? { code: err.code } : {} } : err instanceof InteractionSubmissionError ? {
          // Written for the player (or names a malformed request):
          // nothing was stored and no turn started.
          message: err.message,
          code: err.code,
          ...err instanceof FormRejectedError ? { details: { issues: err.issues } } : {}
        } : { message: isDev ? message : "Internal server error" }
      ).catch(() => {
      });
    } finally {
      control.release();
      eventBusUnsubscribe?.();
      try {
        if (credentialKeys.length > 0) {
          const queuedIds = new Set(
            (await listRuntimeJobs(store, { sessionId, statuses: ["queued"] })).map((job) => job.jobId)
          );
          for (const key of credentialKeys)
            if (!queuedIds.has(key.jobId))
              c.get("runtimeJobCredentials")?.discard(key);
        }
      } catch (error) {
        console.warn("[actions] credential handoff cleanup failed", error);
      }
      await writes.drain();
      writes.close();
      await closeSseDelivery(stream);
    }
  });
});
export {
  actionRoutes
};
