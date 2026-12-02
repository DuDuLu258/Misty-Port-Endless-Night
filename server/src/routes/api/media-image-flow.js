import { Hono } from "hono";
import { mediaImageFlowV1 } from "@covel/shared";
import { resolveSessionParam } from "./session/session-guard.js";
async function resolveMediaImageFlow(store, host, sessionId, signal = new AbortController().signal) {
  if (!host) return void 0;
  const session = await store.getSession(sessionId);
  if (!session) return void 0;
  return host.createExecution({
    sessionId,
    locale: session.locale ?? "zh-CN",
    signal,
    readPluginData: (pluginId, namespace) => store.listPluginData(sessionId, pluginId, namespace)
  }).run(mediaImageFlowV1, {});
}
const mediaImageFlowRoutes = new Hono();
mediaImageFlowRoutes.get("/:id/media/image-flow", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const flow = await resolveMediaImageFlow(
    c.get("store"),
    c.get("pluginExtensions"),
    guard.session.id,
    c.req.raw.signal
  );
  return c.json({ flow: flow ?? null });
});
export {
  mediaImageFlowRoutes,
  resolveMediaImageFlow
};
