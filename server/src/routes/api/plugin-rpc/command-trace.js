import { createTurnEmitter } from "@covel/runtime";
function commandTracePayload(command, invocation) {
  return {
    invocationId: invocation.invocationId,
    commandId: invocation.commandId,
    command: invocation.command,
    pluginId: command.pluginId,
    action: command.action,
    source: invocation.source,
    canonical: invocation.canonical,
    raw: invocation.raw,
    argv: invocation.argv,
    args: invocation.args
  };
}
async function runTracedCommand(args) {
  const emitter = createTurnEmitter({
    store: args.store,
    eventBus: args.eventBus,
    sessionId: args.sessionId,
    turnId: args.invocation.invocationId,
    traceId: args.invocation.invocationId
  });
  const base = commandTracePayload(args.command, args.invocation);
  const startedAt = performance.now();
  await emitter.emit("command.invoked", base);
  try {
    const result = await args.dispatch();
    const commandResult = result && typeof result === "object" && "result" in result ? result.result : void 0;
    const resultOk = commandResult && typeof commandResult === "object" ? commandResult.ok : void 0;
    await emitter.emit("command.completed", {
      ...base,
      durationMs: Math.max(0, performance.now() - startedAt),
      ...typeof resultOk === "boolean" ? { resultOk } : {}
    });
    return result;
  } catch (error) {
    await emitter.emit("command.failed", {
      ...base,
      durationMs: Math.max(0, performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error)
    });
    throw error;
  }
}
export {
  runTracedCommand
};
