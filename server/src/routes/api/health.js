import { Hono } from "hono";
import { APP_VERSION } from "../../lib/app-version.js";
import { describeStorageCapabilities } from "@covel/store/capabilities";
import { hostProfileOf } from "../../host-profile.js";
const bootId = crypto.randomUUID();
function createHealthRoutes(store, backend, options = {}) {
  const app = new Hono();
  app.get("/", async (c) => {
    const storage = await describeStorageCapabilities({
      dataBackend: backend,
      mediaBackend: options.mediaBackend,
      mediaStore: options.mediaStore,
      vectorBackend: options.vectorBackend,
      store
    });
    return c.json({
      status: "ok",
      version: APP_VERSION,
      bootId,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      // Lets a client offer the operator token entry only where one is checked.
      operatorTokenRequired: hostProfileOf(c).form === "hosted",
      storage,
      vector: storage.vector
    });
  });
  return app;
}
export {
  createHealthRoutes
};
