import {
  createBootstrapCompactorRunner
} from "./compactor.js";
function requestLlmServices(params) {
  return async (c, next) => {
    if (c.get("requestLlmOverridden")) {
      const llmAdapter = c.get("llmAdapter");
      c.set(
        "compactorRunner",
        createBootstrapCompactorRunner({ ...params, llmAdapter })
      );
    }
    await next();
  };
}
export {
  requestLlmServices
};
