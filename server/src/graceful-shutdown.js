import process from "node:process";
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"];
const FORCE_EXIT_AFTER_MS = 1e4;
const registerGracefulShutdown = (server, options = {}) => {
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[shutdown] Received ${signal}, shutting down server...`);
    const shutdownTimer = setTimeout(() => {
      console.log(
        `[shutdown] Server shutdown timed out after ${FORCE_EXIT_AFTER_MS}ms`
      );
      process.exit(1);
    }, FORCE_EXIT_AFTER_MS);
    const finish = async (error) => {
      if (error) {
        console.error("[shutdown] Server shutdown failed:", error);
        process.exit(1);
        return;
      }
      console.log("[shutdown] Server stopped.");
      if (options.drain) {
        try {
          await options.drain();
        } catch (err) {
          console.error("[shutdown] resource drain failed:", err);
        }
      }
      clearTimeout(shutdownTimer);
      process.exit(0);
    };
    server.close((error) => {
      void finish(error);
    });
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  };
  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => {
      shutdown(signal);
    });
  }
  if (typeof process.send === "function") {
    process.once("disconnect", () => shutdown("disconnect"));
    if (!process.connected) shutdown("disconnect");
  }
  process.on("message", (message) => {
    if (message !== null && typeof message === "object" && "type" in message && message.type === "covel:shutdown") {
      shutdown("IPC");
    }
  });
};
export {
  registerGracefulShutdown
};
