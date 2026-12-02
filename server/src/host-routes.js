import { createModelDbRoutes } from "./routes/model-db.js";
import { createMiscApiRoutes } from "./routes/misc-api.js";
import { createConfigApiRoutes } from "./routes/config-api.js";
import { createRawConfigApiRoutes } from "./routes/raw-config-api.js";
import { createAppUpdateRoutes } from "./routes/app-update.js";
function mountApiRoutes(app, deps) {
  app.route("/", deps.api.app);
  app.route("/", createModelDbRoutes(deps.ai));
  app.route(
    "/",
    createMiscApiRoutes(deps.ai, deps.api.registry, deps.store, deps.apiKeys)
  );
  app.route(
    "/",
    createConfigApiRoutes({
      apiKeys: deps.apiKeys,
      ...deps.externalApiKeys ? { externalApiKeys: deps.externalApiKeys } : {}
    })
  );
  app.route("/", createRawConfigApiRoutes({ ai: deps.ai }));
  app.route("/", createAppUpdateRoutes());
}
export {
  mountApiRoutes
};
