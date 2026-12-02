import { errorBody } from "../../../api-error.js";
import {
  DIMENSION_DATA_NAMESPACE,
  concealedRuntimeIds,
  dimensionRecordSchema
} from "@covel/shared";
import { commitExecution } from "../commit-execution.js";
import {
  createTurnEmitter,
  createDetachedProposalGuard,
  executeTurn,
  buildHookSettings,
  snapshotUserSettings
} from "@covel/runtime";
import {
  withBackgroundSessionLock
} from "../../../lib/session-lock.js";
import {
  sessionApprovalScope,
  sessionIncarnationIdentity
} from "../session/session-guard.js";
import { buildSessionHookScope } from "../session/hook-scope.js";
import { RuntimeJobQueueFullError, listSettlingRuntimeJobs } from "./jobs.js";
import {
  heldJobsRelease
} from "../suspension-abandon.js";
class SessionApprovalScopeChangedError extends Error {
  constructor() {
    super("approval scope changed while the runtime request was waiting");
    this.name = "SessionApprovalScopeChangedError";
  }
}
class SessionNotActiveError extends Error {
  constructor(status) {
    super(`session is ${status}; runtime execution refused`);
    this.status = status;
    this.name = "SessionNotActiveError";
  }
  status;
}
async function requireLiveScope(store, sessionId, pluginId, approvalScope) {
  const live = await store.getSession(sessionId);
  if (!live) throw new SessionNotActiveError("deleted");
  if (live.status !== "active") throw new SessionNotActiveError(live.status);
  if (sessionApprovalScope(live, pluginId) !== approvalScope)
    throw new SessionApprovalScopeChangedError();
  return live;
}
function runtimeQueueErrorResponse(c, err) {
  if (err instanceof SessionNotActiveError)
    return c.json(errorBody(err.message, { code: "session_not_active" }), 409);
  if (err instanceof SessionApprovalScopeChangedError)
    return c.json(
      errorBody(err.message, { code: "approval_scope_changed" }),
      409
    );
  if (err instanceof RuntimeJobQueueFullError)
    return c.json(
      errorBody(err.message, { code: "background_queue_full" }),
      429
    );
  throw err;
}
function backgroundRuntimeLockId(sessionId, runtimeId) {
  return `background-runtime:${JSON.stringify([sessionId, runtimeId])}`;
}
function queuedRunOptions(control) {
  return {
    ...control.expectedSessionIncarnation ? { expectedSessionIncarnation: control.expectedSessionIncarnation } : {},
    ...control.expectedPluginVersion !== void 0 ? { expectedPluginVersion: control.expectedPluginVersion } : {},
    ...control.beforeExecute ? { beforeExecute: control.beforeExecute } : {},
    ...control.executionFinished ? { executionFinished: control.executionFinished } : {},
    ...control.beforeCommit ? { beforeCommit: control.beforeCommit } : {}
  };
}
function createPluginRpcRuntimeTurnRunner(ctx) {
  function activeRuntimes() {
    return ctx.pluginRegistry?.getActiveRuntimes(ctx.sessionId) ?? ctx.activeRuntimes;
  }
  async function withSnapshot(fn, beforeCapture) {
    if (ctx.withSnapshot) return ctx.withSnapshot(fn, beforeCapture);
    if (beforeCapture)
      await ctx.sessionLock.withLock(ctx.sessionId, beforeCapture);
    return fn();
  }
  function executionControl(signal) {
    const current = ctx.deps.turnControl;
    return signal ? {
      ...current,
      executionSignal: current?.executionSignal ? AbortSignal.any([current.executionSignal, signal]) : signal
    } : current;
  }
  function assertApprovalScope(session, runtimeId) {
    const pluginId = activeRuntimes().find(
      (runtime) => runtime.name === runtimeId
    )?.pluginId;
    const expected = pluginId ? ctx.approvalScopes.get(pluginId) : void 0;
    if (!pluginId || !expected || sessionApprovalScope(session, pluginId) !== expected) {
      throw new SessionApprovalScopeChangedError();
    }
  }
  async function requireLiveApprovedSession(runtimeId) {
    const live = await ctx.store.getSession(ctx.sessionId);
    if (!live) {
      throw new SessionNotActiveError("deleted");
    }
    if (live.status !== "active") {
      throw new SessionNotActiveError(live.status);
    }
    assertApprovalScope(live, runtimeId);
    return live;
  }
  function hookScopeFor(activePluginIds, userSettings) {
    if (!ctx.pluginRegistry) {
      return {
        activePluginIds: new Set(
          activeRuntimes().map((runtime) => runtime.pluginId)
        ),
        settings: buildHookSettings(activeRuntimes(), userSettings)
      };
    }
    return buildSessionHookScope({
      pluginRegistry: ctx.pluginRegistry,
      activePluginIds,
      userSettings
    });
  }
  async function processTurnResults(execution, emitter, hookScope, opts = {}) {
    const turnResult = execution.result;
    const release = ctx.heldJobs ? heldJobsRelease(ctx.heldJobs, ctx.sessionId) : void 0;
    const outcome = await commitExecution({
      ...release ? { enqueueReleasedJobsInTx: release.enqueueInTx } : {},
      memorySystem: ctx.memorySystem,
      imageFlowRuntimeIds: await ctx.resolveImageFlowRuntimeIds?.(),
      signal: opts.executionSignal,
      completion: opts.completionKind === "detached" ? { kind: "detached", turnId: turnResult.turnId } : {
        kind: "turn",
        turnId: turnResult.turnId,
        durationMs: turnResult.durationMs
      },
      onFinalized: async (outcome2) => {
        for (const fp of outcome2.failedProposals) {
          await emitter.emit("proposal.failed", {
            proposalId: fp.proposal.id,
            proposalType: fp.proposal.type,
            runtimeId: fp.proposal.source.runtimeId,
            pluginId: fp.proposal.source.pluginId,
            error: fp.error
          });
        }
      },
      store: ctx.store,
      execution,
      activePluginIds: hookScope.activePluginIds,
      ...ctx.hookPipeline ? { hookPipeline: ctx.hookPipeline } : {},
      eventBus: ctx.eventBus,
      emitter,
      ...opts.extraInTx ? { extraInTx: opts.extraInTx } : {},
      ...opts.proposalGuard ? { proposalGuard: opts.proposalGuard } : {},
      // MediaRef canonicalization / ownership for published export values.
      ...ctx.deps.mediaStore ? { mediaStore: ctx.deps.mediaStore } : {}
    });
    const committed = outcome.status === "committed";
    if (committed) await release?.publish();
    const conflict = outcome.failedProposals.find(
      (item) => item.proposal.type === "dimension.update" && item.code === "dimension-version-conflict"
    );
    const currentVersions = conflict ? Object.fromEntries(
      (await ctx.store.listPluginData(
        ctx.sessionId,
        conflict.proposal.source.pluginId,
        DIMENSION_DATA_NAMESPACE
      )).map((row) => [
        row.key,
        dimensionRecordSchema.parse(row.value).version
      ])
    ) : void 0;
    return {
      ...currentVersions ? {
        dimensionConflict: {
          code: "dimension-version-conflict",
          currentVersions
        }
      } : {},
      committed,
      failedProposalCount: outcome.failedProposals.length,
      snapshotFailed: outcome.snapshotFailed,
      ...outcome.error ? { error: outcome.error } : {}
    };
  }
  async function runDetached(runtimeId, turnInput, emitter, opts = {}) {
    const userSettings = snapshotUserSettings(turnInput.userSettings);
    const executionInput = { ...turnInput, userSettings };
    const turnControl = executionControl(opts.executionSignal);
    const executionSignal = turnControl?.executionSignal;
    const waitBudget = {
      startedAt: performance.now(),
      deadline: Infinity
    };
    const retryAdmission = /* @__PURE__ */ Symbol(
      "retry settled admission without runtime lock"
    );
    const needsSettle = !opts.expectedSessionIncarnation && ctx.withSettledLock;
    let settleTimedOut = false;
    const jobLockId = backgroundRuntimeLockId(ctx.sessionId, runtimeId);
    const assertPluginVersion = () => {
      if (opts.expectedPluginVersion === void 0) return;
      const target = activeRuntimes().find(
        (runtime) => runtime.name === runtimeId
      );
      if (target?.version !== opts.expectedPluginVersion) {
        throw new SessionApprovalScopeChangedError();
      }
    };
    for (; ; ) {
      if (needsSettle) {
        await ctx.withSettledLock(async () => {
          settleTimedOut = (await listSettlingRuntimeJobs(ctx.store, ctx.sessionId)).length > 0;
        }, waitBudget);
      }
      try {
        return await ctx.sessionLock.withLock(
          jobLockId,
          () => withSnapshot(
            async () => {
              const target = activeRuntimes().find(
                (runtime) => runtime.name === runtimeId
              );
              if (!target || opts.expectedPluginId && target.pluginId !== opts.expectedPluginId) {
                throw new SessionApprovalScopeChangedError();
              }
              const proposalGuard = opts.completionKind === "detached" ? createDetachedProposalGuard(target) : opts.proposalGuard;
              executionSignal?.throwIfAborted();
              const executionScope = await withBackgroundSessionLock(
                ctx.sessionLock,
                ctx.sessionId,
                async () => {
                  const live = await requireLiveApprovedSession(runtimeId);
                  if (opts.expectedSessionIncarnation && sessionIncarnationIdentity(live) !== opts.expectedSessionIncarnation) {
                    throw new SessionApprovalScopeChangedError();
                  }
                  assertPluginVersion();
                  await opts.beforeExecute?.();
                  executionSignal?.throwIfAborted();
                  return hookScopeFor(live.activePlugins, userSettings);
                },
                executionSignal
              );
              const execution = await executeTurn(
                executionInput,
                activeRuntimes(),
                {
                  ...ctx.deps,
                  hookScope: executionScope,
                  store: ctx.store,
                  eventBus: ctx.eventBus,
                  emitter,
                  ...ctx.hookPipeline ? { hookPipeline: ctx.hookPipeline } : {},
                  turnControl
                }
              );
              opts.executionFinished?.();
              const { result } = execution;
              if (opts.rejectSuspension === true && [
                ...result.runtimeResults,
                ...result.nestedRuntimeResults ?? []
              ].some((runtimeResult) => runtimeResult.status === "suspended")) {
                throw new Error("background runtimes cannot suspend for input");
              }
              const outcome = await withBackgroundSessionLock(
                ctx.sessionLock,
                ctx.sessionId,
                async () => {
                  const live = await ctx.store.getSession(ctx.sessionId);
                  if (!live) {
                    throw new SessionNotActiveError("deleted");
                  }
                  if (live.status !== "active") {
                    throw new SessionNotActiveError(live.status);
                  }
                  assertApprovalScope(live, runtimeId);
                  assertPluginVersion();
                  if (opts.expectedSessionIncarnation && sessionIncarnationIdentity(live) !== opts.expectedSessionIncarnation) {
                    throw new SessionApprovalScopeChangedError();
                  }
                  if (opts.beforeCommit) {
                    await opts.beforeCommit({
                      backgroundTurnId: result.turnId,
                      backgroundExecutionId: result.executionContext.executionId
                    });
                  }
                  const completeInTx = opts.completeInTx;
                  return processTurnResults(
                    execution,
                    emitter,
                    hookScopeFor(live.activePlugins, userSettings),
                    {
                      executionSignal,
                      ...completeInTx ? { extraInTx: (tx) => completeInTx(tx, result) } : {},
                      ...proposalGuard ? { proposalGuard } : {},
                      ...opts.completionKind !== void 0 ? { completionKind: opts.completionKind } : {}
                    }
                  );
                },
                executionSignal
              );
              return { turnResult: result, commit: outcome };
            },
            needsSettle && !settleTimedOut ? async () => {
              if ((await listSettlingRuntimeJobs(ctx.store, ctx.sessionId)).length)
                throw retryAdmission;
            } : void 0
          )
        );
      } catch (error) {
        if (error !== retryAdmission) throw error;
      }
    }
  }
  async function runManualTurn(args) {
    const emitter = createTurnEmitter({
      store: ctx.store,
      eventBus: ctx.eventBus,
      sessionId: ctx.sessionId,
      turnId: args.turnId,
      concealedRuntimeIds: concealedRuntimeIds(activeRuntimes())
    });
    const turnInput = {
      sessionId: ctx.sessionId,
      turnId: args.turnId,
      playerMessage: "",
      locale: ctx.session.locale,
      // A manual RPC trigger is not a player turn.
      origin: "manual",
      manualTrigger: {
        runtimeId: args.runtimeId,
        ...args.sourceTurnId ? { sourceTurnId: args.sourceTurnId } : {},
        ...args.payload !== void 0 && args.payload !== null ? { payload: args.payload } : {},
        ...args.retrySeedResults && args.retrySeedResults.length > 0 ? { retrySeedResults: args.retrySeedResults } : {}
      },
      ...ctx.session.runtimeModelOverrides ? { runtimeModelOverrides: ctx.session.runtimeModelOverrides } : {},
      ...args.userSettings && Object.keys(args.userSettings).length > 0 ? { userSettings: args.userSettings } : {}
    };
    const userSettings = snapshotUserSettings(turnInput.userSettings);
    const executionInput = { ...turnInput, userSettings };
    const turnControl = executionControl(args.executionSignal);
    const executionSignal = turnControl?.executionSignal;
    const { result, commit } = args.detached ? await runDetached(args.runtimeId, executionInput, emitter, {
      executionSignal: args.executionSignal,
      ...queuedRunOptions(args),
      ...args.completeInTx ? { completeInTx: args.completeInTx } : {},
      rejectSuspension: true
    }).then((r) => ({
      result: r.turnResult,
      commit: r.commit
    })) : await (ctx.withSettledLock ?? ((fn) => ctx.sessionLock.withLock(ctx.sessionId, fn)))(
      () => withSnapshot(async () => {
        const live = await requireLiveApprovedSession(args.runtimeId);
        const hookScope = hookScopeFor(live.activePlugins, userSettings);
        executionSignal?.throwIfAborted();
        const execution = await executeTurn(
          executionInput,
          activeRuntimes(),
          {
            ...ctx.deps,
            hookScope,
            turnControl,
            store: ctx.store,
            eventBus: ctx.eventBus,
            emitter,
            ...ctx.hookPipeline ? { hookPipeline: ctx.hookPipeline } : {}
          }
        );
        const completeInTx = args.completeInTx;
        const outcome = await processTurnResults(
          execution,
          emitter,
          hookScope,
          {
            executionSignal,
            ...completeInTx ? { extraInTx: (tx) => completeInTx(tx, execution.result) } : {}
          }
        );
        return { result: execution.result, commit: outcome };
      })
    );
    return {
      commit,
      turnId: args.turnId,
      runtimeResults: result.runtimeResults.map((rr) => ({
        runtimeId: rr.runtimeId,
        pluginId: rr.pluginId,
        status: rr.status,
        durationMs: rr.durationMs,
        ...rr.error ? { error: rr.error } : {},
        output: rr.output
      })),
      durationMs: result.durationMs,
      ...result.abortReason ? { abortReason: result.abortReason } : {},
      deferredFollowers: result.deferredFollowers ?? []
    };
  }
  async function runDeferredFollowerTurn(args) {
    const emitter = createTurnEmitter({
      store: ctx.store,
      eventBus: ctx.eventBus,
      sessionId: ctx.sessionId,
      turnId: args.followerTurnId,
      concealedRuntimeIds: concealedRuntimeIds(activeRuntimes())
    });
    const turnInput = {
      sessionId: ctx.sessionId,
      turnId: args.followerTurnId,
      playerMessage: "",
      locale: ctx.session.locale,
      // A deferred background follower is not a player turn.
      origin: "background",
      manualTrigger: {
        runtimeId: args.runtimeId,
        triggerEvent: args.triggerEvent
      },
      ...ctx.session.runtimeModelOverrides ? { runtimeModelOverrides: ctx.session.runtimeModelOverrides } : {},
      ...args.userSettings && Object.keys(args.userSettings).length > 0 ? { userSettings: args.userSettings } : {}
    };
    return runDetached(args.runtimeId, turnInput, emitter, {
      executionSignal: args.executionSignal,
      ...queuedRunOptions(args),
      ...args.completeInTx ? { completeInTx: args.completeInTx } : {},
      rejectSuspension: true
    });
  }
  async function runDetachedStage(args) {
    const emitter = createTurnEmitter({
      store: ctx.store,
      eventBus: ctx.eventBus,
      sessionId: ctx.sessionId,
      turnId: args.backgroundTurnId,
      concealedRuntimeIds: concealedRuntimeIds(activeRuntimes())
    });
    const turnInput = {
      sessionId: ctx.sessionId,
      turnId: args.backgroundTurnId,
      playerMessage: "",
      locale: ctx.session.locale,
      origin: "background",
      parentTurnId: args.descriptor.sourceTurnId,
      detachedStage: {
        jobId: args.descriptor.jobId,
        runtimeId: args.descriptor.runtimeId,
        sourceTurnId: args.descriptor.sourceTurnId,
        sourceExecutionId: args.descriptor.sourceExecutionId,
        sourceExecutionStartedAt: args.descriptor.sourceExecutionStartedAt,
        ...typeof args.descriptor.sourceLogicalTurn === "number" ? { sourceLogicalTurn: args.descriptor.sourceLogicalTurn } : {},
        ...args.descriptor.sourceLogicalTurnId ? { sourceLogicalTurnId: args.descriptor.sourceLogicalTurnId } : {},
        upstreamResults: args.descriptor.upstreamResults,
        turnDigest: args.descriptor.turnDigest
      },
      ...args.modelOverride ? { modelOverride: args.modelOverride } : {},
      ...args.runtimeModelOverrides ? { runtimeModelOverrides: args.runtimeModelOverrides } : {},
      ...args.userSettings ? { userSettings: args.userSettings } : {}
    };
    return runDetached(args.descriptor.runtimeId, turnInput, emitter, {
      expectedSessionIncarnation: args.expectedSessionIncarnation,
      ...args.descriptor.pluginVersion ? { expectedPluginVersion: args.descriptor.pluginVersion } : {},
      beforeCommit: args.beforeCommit,
      completeInTx: args.completeInTx,
      ...args.beforeExecute ? { beforeExecute: args.beforeExecute } : {},
      ...args.executionFinished ? { executionFinished: args.executionFinished } : {},
      ...args.executionSignal ? { executionSignal: args.executionSignal } : {},
      expectedPluginId: args.descriptor.pluginId,
      completionKind: "detached",
      rejectSuspension: true
    });
  }
  return { runManualTurn, runDeferredFollowerTurn, runDetachedStage };
}
export {
  SessionApprovalScopeChangedError,
  SessionNotActiveError,
  backgroundRuntimeLockId,
  createPluginRpcRuntimeTurnRunner,
  requireLiveScope,
  runtimeQueueErrorResponse
};
