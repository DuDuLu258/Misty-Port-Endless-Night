import { Hono } from "hono";
import { errorBody, readJsonBody } from "../../api-error.js";
import {
  ServerSettingsValidationError
} from "../../lib/server-settings.js";
import { accessGuard } from "../../host-profile.js";
function createServerSettingsRoutes(settings) {
  const app = new Hono();
  app.get("/", async (c) => {
    await settings.load();
    return c.json(settings.describe());
  });
  app.put("/", accessGuard("server.settings"), async (c) => {
    const parsed = await readJsonBody(c);
    if (parsed instanceof Response) return parsed;
    await settings.load();
    let patch;
    try {
      patch = settings.parsePatch(parsed.body);
    } catch (error) {
      if (!(error instanceof ServerSettingsValidationError)) throw error;
      return c.json(
        errorBody(error.message, {
          code: error.code,
          ...error.key ? { details: { key: error.key } } : {}
        }),
        error.code === "server_setting_fixed" ? 409 : 400
      );
    }
    await settings.write(patch);
    return c.json(settings.describe());
  });
  return app;
}
export {
  createServerSettingsRoutes
};
