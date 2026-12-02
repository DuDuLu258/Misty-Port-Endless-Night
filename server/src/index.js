import "./dev-home-bootstrap.js";
import { serve } from "@hono/node-server";
import { readRuntimeEnv } from "@covel/shared";
import { app, drainServerResources, hostProfile } from "./app.js";
import { registerGracefulShutdown } from "./graceful-shutdown.js";
import { bindWarnings } from "./host-profile.js";
const env = readRuntimeEnv();
const { serverPort: port, bindHost } = env;
console.log(`Starting server on ${bindHost}:${port}...`);
for (const warning of bindWarnings(hostProfile, bindHost)) {
  console.warn(warning);
}
const server = serve(
  {
    fetch: app.fetch,
    port,
    hostname: bindHost
  },
  (info) => {
    console.log(`Server running at http://${info.address}:${info.port}`);
    if (process.connected && process.send) {
      process.send({ type: "covel:ready", port: info.port }, (error) => {
        if (error) console.warn("[desktop] Readiness IPC failed:", error);
      });
    }
  }
);
registerGracefulShutdown(server, { drain: drainServerResources });
