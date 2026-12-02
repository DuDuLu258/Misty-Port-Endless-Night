import { PLUGIN_FRAME_PATH, PLUGIN_FRAME_RESPONSE_CSP } from "@covel/shared";
function pluginFrameHeaders() {
  return async (c, next) => {
    await next();
    if (c.req.path !== PLUGIN_FRAME_PATH) return;
    c.header("Content-Security-Policy", PLUGIN_FRAME_RESPONSE_CSP);
    c.header("Cache-Control", "no-cache");
  };
}
export {
  pluginFrameHeaders
};
