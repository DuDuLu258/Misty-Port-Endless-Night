import { errorBody } from "../api-error.js";
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
function hostnameOf(host) {
  try {
    const url = new URL(`http://${host.trim()}`);
    return url.username || url.password || url.pathname !== "/" ? void 0 : url.hostname;
  } catch {
    return void 0;
  }
}
function createHostGuardMiddleware(network) {
  if (!network.checkHost) return (_c, next) => next();
  const allowed = new Set(LOOPBACK_HOSTS);
  for (const entry of network.allowedHosts) {
    const name = hostnameOf(entry);
    if (name) allowed.add(name);
  }
  return async (c, next) => {
    const host = c.req.header("host");
    if (host === void 0) return next();
    const name = hostnameOf(host);
    if (name !== void 0 && allowed.has(name)) return next();
    return c.json(
      errorBody(
        `This server does not answer to the host name "${host}". Open it at localhost, or add the name to COVEL_ALLOWED_HOSTS.`,
        { code: "host_not_allowed" }
      ),
      403
    );
  };
}
export {
  createHostGuardMiddleware
};
