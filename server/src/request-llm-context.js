import { AsyncLocalStorage } from "node:async_hooks";
const requestLlmContext = new AsyncLocalStorage();
function getRequestLlmOptions() {
  return requestLlmContext.getStore();
}
function withRequestLlmOptions(options, task) {
  return requestLlmContext.run(options, task);
}
export {
  getRequestLlmOptions,
  withRequestLlmOptions
};
