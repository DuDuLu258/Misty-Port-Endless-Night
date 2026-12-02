import { Hono } from "hono";
import { DEFAULT_LOCALE } from "@covel/shared";
import { describeAuthoringSurface } from "../../authoring/describe.js";
import { normalizeLocale } from "../../lib/validators.js";
import { buildFrameworkCapabilities } from "./discovery.js";
const frameworkRoutes = new Hono();
frameworkRoutes.get("/capabilities", (c) => {
  return c.json(buildFrameworkCapabilities(c.get("builtinToolNames")));
});
frameworkRoutes.get("/authoring", async (c) => {
  const registry = c.get("pluginRegistry");
  if (!registry)
    return c.json({
      files: [],
      destinations: [],
      contracts: [],
      plugins: [],
      packs: []
    });
  return c.json(
    await describeAuthoringSurface(registry, {
      locale: normalizeLocale(c.req.query("locale"), DEFAULT_LOCALE)
    })
  );
});
export {
  frameworkRoutes
};
