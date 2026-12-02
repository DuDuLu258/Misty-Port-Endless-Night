const CHANNEL = "covel_event_bus";
async function createPgEventTransport(databaseUrl) {
  const { default: postgres } = await import("postgres");
  const resetHandlers = /* @__PURE__ */ new Set();
  const reset = () => {
    for (const handler of resetHandlers) handler();
  };
  const sql = postgres(databaseUrl, { max: 1 });
  const handlers = /* @__PURE__ */ new Set();
  try {
    await sql.listen(
      CHANNEL,
      (payload) => {
        for (const handler of handlers) {
          try {
            handler(payload);
          } catch (err) {
            console.error("[pg-event-transport] handler error:", err);
          }
        }
      },
      reset
    );
  } catch (error) {
    await sql.end({ timeout: 1 }).catch(() => void 0);
    throw error;
  }
  let closing;
  return {
    publish(payload) {
      return sql.notify(CHANNEL, payload).then(() => void 0);
    },
    subscribe(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    onReset(handler) {
      resetHandlers.add(handler);
      return () => {
        resetHandlers.delete(handler);
      };
    },
    close() {
      if (!closing) {
        handlers.clear();
        resetHandlers.clear();
        closing = sql.end({ timeout: 1 });
      }
      return closing;
    }
  };
}
export {
  createPgEventTransport
};
